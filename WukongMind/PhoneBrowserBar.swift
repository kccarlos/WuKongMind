import SwiftUI
import UIKit.UIGestureRecognizerSubclass
import WebKit

// MARK: - Browser bar (shared morphing glass capsule on iPhone & iPad split)
//
// The page sits in a NavigationStack (no navigation bar) with one floating glass
// capsule driven continuously by scroll progress `p ∈ [0, 1]` (`BrowserBarMorph.swift`):
// - Expanded (`p = 0`):
//   - iPhone / narrow iPad (`split == nil`): address field (Page menu at leading edge,
//     middle-truncated domain or "Search or enter address" on Home, Reload at trailing
//     edge on pages), Tabs, and the Agent ring. Going back is the left edge swipe, the
//     Page menu and a VoiceOver action. On Home, the bar stays expanded (`p = 0`).
//   - iPad split (`split != nil`): `pageColumnWidth - 24 × 52 pt` across the top
//     of the page column (`top safe area + 6 pt`), holding Back, Forward, centred
//     address field (Page menu, domain, Reload, max 520 pt), Tabs, Mic (when available),
//     and `SplitPanelToggle`.
// - Collapsed (`p = 1`): centred pill (`120…240 × 34 pt` on iPhone, `200 × 34 pt`
//   centred over the page column at `top safe area + 2 pt` on iPad split, `44 pt`
//   hit target) with lock (or 16 pt turning Agent ring + scripts seal while Agent
//   works) and domain; tapping springs back to `p = 0`.
// - While editing the address, `AddressEditBar` replaces the bar. While a page
//   form field raises the keyboard, `p` freezes and the bottom bar hides under
//   the keyboard (top bar stays in place, frozen).

struct PhoneBrowser<Page: View>: View {
    @ObservedObject var app: AppModel
    @ObservedObject var browser: ForumBrowserModel
    @ObservedObject var voice: VoiceController
    @ObservedObject private var router: PresentationRouter
    /// Resolved: `.top` or `.bottom`.
    let position: BrowserBarPosition
    let actions: BrowserActions
    /// Bumped by ⌘L to start editing the address.
    var addressFocusRequest = 0
    /// The window width.
    var width: CGFloat = 0
    /// iPad split layout: the page column width and AI panel toggle; nil on iPhone / narrow iPad.
    var split: SplitBarContext?
    @ViewBuilder let page: (CGFloat) -> Page

    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    init(
        app: AppModel,
        browser: ForumBrowserModel,
        voice: VoiceController,
        position: BrowserBarPosition,
        actions: BrowserActions,
        addressFocusRequest: Int = 0,
        width: CGFloat = 0,
        split: SplitBarContext? = nil,
        @ViewBuilder page: @escaping (CGFloat) -> Page
    ) {
        self.app = app
        self.browser = browser
        self.voice = voice
        self.router = app.router
        self.position = position
        self.actions = actions
        self.addressFocusRequest = addressFocusRequest
        self.width = width
        self.split = split
        self.page = page
    }

    private var isSplit: Bool {
        let liveWidth = router.windowWidth > 0 ? router.windowWidth : width
        return router.splitLayout ?? (liveWidth > 0 ? ContentView.usesSplitLayout(width: liveWidth) : split != nil)
    }

    private var isLandscape: Bool {
        verticalSizeClass == .compact
    }

    /// Hardware/container bottom safe area excluding software keyboards so focusing a page
    /// form field or address bar never inflates `expandedBottomInset`.
    private var resolvedSafeAreaBottom: CGFloat {
        BrowserBarFontMetrics.normalSceneSafeAreaBottom()
    }

    private var resolvedContainerWidth: CGFloat {
        if router.windowWidth > 0 { return router.windowWidth }
        if width > 0 { return width }
        return BrowserBarFontMetrics.normalSceneWindow()?.bounds.width ?? 390
    }

    var body: some View {
        let safeAreaBottom = resolvedSafeAreaBottom
        let containerWidth = resolvedContainerWidth
        let resolvedPosition = isSplit ? BrowserBarPosition.top : app.settings.browserBarPosition.resolved(isSplit: false)
        let dockClearance = BrowserBarFontMetrics.bottomDockClearance(
            app: app,
            browser: browser,
            voice: voice,
            isSplit: isSplit,
            position: resolvedPosition,
            safeAreaBottom: safeAreaBottom,
            isLandscape: isLandscape,
            dynamicTypeSize: dynamicTypeSize
        )

        page(dockClearance)
        .background {
            PhoneBarObserverHost(
                app: app,
                browser: browser,
                router: router,
                fallbackWidth: containerWidth,
                fallbackSplit: split,
                addressFocusRequest: addressFocusRequest,
                safeAreaBottom: safeAreaBottom,
                isLandscape: isLandscape,
                reduceMotion: reduceMotion
            )
        }
        .overlay {
            if UIDevice.current.userInterfaceIdiom == .phone {
                PhoneOnlyMorphingBarHost(
                    app: app,
                    browser: browser,
                    progressModel: browser.barProgressModel,
                    browserAgent: app.browserAgent,
                    scriptStore: app.scriptStore,
                    voice: voice,
                    actions: actions,
                    addressFocusRequest: addressFocusRequest,
                    containerWidth: containerWidth,
                    safeAreaBottom: safeAreaBottom,
                    isLandscape: isLandscape,
                    reduceMotion: reduceMotion,
                    reduceTransparency: reduceTransparency,
                    increasedContrast: colorSchemeContrast == .increased
                )
            } else {
                PhoneMorphingBarHost(
                    app: app,
                    browser: browser,
                    progressModel: browser.barProgressModel,
                    router: router,
                    browserAgent: app.browserAgent,
                    scriptStore: app.scriptStore,
                    voice: voice,
                    actions: actions,
                    fallbackSplit: split,
                    addressFocusRequest: addressFocusRequest,
                    fallbackWidth: containerWidth,
                    safeAreaBottom: safeAreaBottom,
                    isLandscape: isLandscape,
                    reduceMotion: reduceMotion,
                    reduceTransparency: reduceTransparency,
                    increasedContrast: colorSchemeContrast == .increased
                )
            }
        }
        .overlay {
            if !isSplit { RingPullEdge(model: app.ringPull) }
        }
    }
}

/// Always-mounted zero-size observer leaf for the morphing bar.
/// Hanging `.onChange` and `UIResponder.keyboard*Notification` publishers on a dedicated
/// concrete view (never on a `Group` that can become `EmptyView` while the bar is hidden
/// under a page keyboard or a pushed Settings screen) keeps keyboard-hide and
/// lock transitions live at all times without re-evaluating `PhoneBrowser` at 120 Hz.
private struct PhoneBarObserverHost: View {
    @ObservedObject var app: AppModel
    @ObservedObject var browser: ForumBrowserModel
    @ObservedObject var router: PresentationRouter
    let fallbackWidth: CGFloat
    let fallbackSplit: SplitBarContext?
    let addressFocusRequest: Int
    let safeAreaBottom: CGFloat
    let isLandscape: Bool
    let reduceMotion: Bool

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var lastReadyAnswerID: UUID?
    @State private var hasActiveKeyboardSession = false

    private var liveWidth: CGFloat {
        router.windowWidth > 0 ? router.windowWidth : fallbackWidth
    }

    private var isSplit: Bool {
        router.splitLayout ?? (liveWidth > 0 ? ContentView.usesSplitLayout(width: liveWidth) : fallbackSplit != nil)
    }

    private var resolvedPosition: BrowserBarPosition {
        isSplit ? .top : app.settings.browserBarPosition.resolved(isSplit: false)
    }

    private var isBarLockedExpanded: Bool {
        browser.showsForumsHome
            || dynamicTypeSize.isAccessibilitySize
    }

    private var isAnyKeyboardVisible: Bool {
        browser.isSystemKeyboardVisible || browser.isPageFormInputFocused
    }

    /// Keyboard raised by a web-page form field (not our address bar, drawer, root sheet or Home field).
    private var isPageFormKeyboardActive: Bool {
        guard !browser.isEditingAddress, !browser.showsForumsHome else {
            return false
        }
        if browser.isPageFormInputFocused {
            return true
        }
        return isAnyKeyboardVisible && !app.isAIViewShown && app.rootPresentation == nil
    }

    var body: some View {
        let _ = router.splitLayout
        Color.clear
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .onAppear {
                lastReadyAnswerID = app.readyAnswer?.id
                syncMorphConfiguration()
            }
            .onDisappear {
                browser.setSystemKeyboardVisible(false, coalesceHideDuration: .zero)
                browser.setExternalKeyboardFrozen(false)
            }
            .onChange(of: ObjectIdentifier(browser)) { _, _ in
                syncMorphConfiguration()
            }
            .onChange(of: isSplit) { _, _ in
                hasActiveKeyboardSession = false
                browser.setSystemKeyboardVisible(false, coalesceHideDuration: .zero)
                browser.setExternalKeyboardFrozen(false)
                syncMorphConfiguration()
            }
            .onChange(of: safeAreaBottom) { _, _ in
                syncMorphConfiguration()
            }
            .onChange(of: isLandscape) { _, _ in
                syncMorphConfiguration()
            }
            .onChange(of: resolvedPosition) { _, _ in
                syncMorphConfiguration()
            }
            .onChange(of: isBarLockedExpanded) { _, _ in
                syncMorphConfiguration()
            }
            .onChange(of: reduceMotion) { _, _ in
                syncMorphConfiguration()
            }
            .onChange(of: isPageFormKeyboardActive) { _, active in
                browser.setExternalKeyboardFrozen(active)
            }
            .onChange(of: addressFocusRequest) {
                PerfProbe.mark("addressEdit.tap")
                browser.expandChrome(deferIfTracking: false)
                browser.setEditingAddress(true)
            }
            .onChange(of: app.readyAnswer?.id) { _, nextID in
                defer { lastReadyAnswerID = nextID }
                if let nextID, nextID != lastReadyAnswerID, !app.isAIViewShown {
                    browser.expandChrome(deferIfTracking: true)
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { note in
                hasActiveKeyboardSession = true
                updateSystemKeyboardVisibility(from: note, isHideNotification: false)
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { note in
                hasActiveKeyboardSession = true
                updateSystemKeyboardVisibility(from: note, isHideNotification: false)
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
                guard hasActiveKeyboardSession else { return }
                updateSystemKeyboardVisibility(from: note, isHideNotification: false)
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { note in
                hasActiveKeyboardSession = false
                updateSystemKeyboardVisibility(from: note, isHideNotification: true)
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidHideNotification)) { note in
                hasActiveKeyboardSession = false
                updateSystemKeyboardVisibility(from: note, isHideNotification: true)
            }
    }

    private func syncMorphConfiguration() {
        let liveSafeBottom = BrowserBarFontMetrics.normalSceneSafeAreaBottom()
        browser.barMorph.updateLayoutConfiguration(
            managesInsets: true,
            isSplit: isSplit,
            position: resolvedPosition,
            safeAreaBottom: liveSafeBottom > 0 ? liveSafeBottom : safeAreaBottom,
            isLandscape: isLandscape,
            isLockedExpanded: isBarLockedExpanded,
            reduceMotion: reduceMotion
        )
        browser.setExternalKeyboardFrozen(isPageFormKeyboardActive)
    }

    private func updateSystemKeyboardVisibility(from notification: Notification, isHideNotification: Bool) {
        guard (notification.userInfo?[UIResponder.keyboardIsLocalUserInfoKey] as? Bool) != false else { return }
        if isHideNotification {
            browser.setSystemKeyboardVisible(false)
            return
        }
        guard let frame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else {
            return
        }
        if let window = BrowserBarFontMetrics.normalSceneWindow() {
            let localFrame = window.convert(frame, from: window.screen.coordinateSpace)
            let windowBounds = window.bounds
            let intersection = windowBounds.intersection(localFrame)
            let overlapHeight = intersection.isNull ? 0 : intersection.height
            let visible = overlapHeight >= 20 && localFrame.minY < windowBounds.maxY - 16
            browser.setSystemKeyboardVisible(visible)
            return
        }
        let screenBounds = (UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first?.screen.bounds) ?? CGRect(x: 0, y: 0, width: 402, height: frame.maxY)
        let intersection = screenBounds.intersection(frame)
        let overlapHeight = intersection.isNull ? 0 : intersection.height
        // Measure direct screen intersection (do not subtract `safeAreaBottom`, which is 34 pt on
        // Face ID iPhones and would swallow WebKit's 44–54 pt compact `^ v ✓` input-assistant bar
        // when a hardware keyboard is attached). When hidden, `frame.minY >= screenBounds.maxY`.
        let visible = overlapHeight >= 20 && frame.minY < screenBounds.maxY - 16
        browser.setSystemKeyboardVisible(visible)
    }
}

// MARK: - Shared Address Editing Bar & Split Top Bar Host

private struct AddressEditBar: View {
    let app: AppModel
    let browser: ForumBrowserModel
    @ObservedObject var editState: AddressEditState
    let actions: BrowserActions
    let addressFocusRequest: Int
    let browserAddressFocusRequest: Int

    @State private var addressError: AddressError?
    @FocusState private var addressFocused: Bool

    init(
        app: AppModel,
        browser: ForumBrowserModel,
        actions: BrowserActions,
        addressFocusRequest: Int,
        browserAddressFocusRequest: Int
    ) {
        self.app = app
        self.browser = browser
        self.editState = browser.addressEditState
        self.actions = actions
        self.addressFocusRequest = addressFocusRequest
        self.browserAddressFocusRequest = browserAddressFocusRequest
    }

    var body: some View {
        let _ = PerfProbe.hit("AddressEditBar.body")
        HStack(spacing: DCTheme.spacingS) {
            HStack(spacing: 6) {
                Image(systemName: "globe")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                TextField("Search or enter address", text: $editState.draft)
                    .textContentType(.URL)
                    .keyboardType(.webSearch)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .submitLabel(.go)
                    .focused($addressFocused)
                    .onSubmit(commitAddress)
                    .onKeyPress(.downArrow) {
                        let rows = currentSuggestionRows
                        guard !rows.isEmpty else { return .ignored }
                        DispatchQueue.main.async {
                            editState.moveSelection(delta: 1, rowCount: rows.count)
                        }
                        return .handled
                    }
                    .onKeyPress(.upArrow) {
                        let rows = currentSuggestionRows
                        guard !rows.isEmpty else { return .ignored }
                        DispatchQueue.main.async {
                            editState.moveSelection(delta: -1, rowCount: rows.count)
                        }
                        return .handled
                    }
                    .onChange(of: editState.draft) { _, _ in
                        PerfProbe.mark("address.keystroke")
                    }
                    .accessibilityIdentifier("addressField")
                    // Select the whole address so typing replaces it, like Safari.
                    .onReceive(
                        NotificationCenter.default.publisher(for: UITextField.textDidBeginEditingNotification)
                    ) { notification in
                        guard let textField = notification.object as? UITextField else { return }
                        PerfProbe.mark("addressEdit.focus")
                        textField.selectAll(nil)
                    }
                    .task(id: browserAddressFocusRequest) {
                        for delayMs in [0, 50, 150, 350] {
                            if delayMs > 0 {
                                try? await Task.sleep(for: .milliseconds(delayMs))
                            }
                            guard !Task.isCancelled, browser.isEditingAddress else { return }
                            if !addressFocused {
                                addressFocused = true
                            }
                        }
                    }
                if !editState.draft.isEmpty {
                    Button {
                        editState.draft = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 17))
                            .foregroundStyle(.secondary)
                            .frame(width: 32, height: DCTheme.controlHeight)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear address")
                    .accessibilityShowsLargeContentViewer {
                        Label("Clear address", systemImage: "xmark.circle.fill")
                    }
                }
            }
            .padding(.leading, 12)
            .padding(.trailing, 6)
            .frame(minHeight: DCTheme.controlHeight)
            .background(Color(uiColor: .tertiarySystemFill), in: Capsule())
            .overlay { Capsule().strokeBorder(Color.accentColor, lineWidth: 1.5) }

            // Esc / ⌘. too, like Safari.
            Button("Cancel") {
                closeAddressBar()
            }
            .fixedSize(horizontal: true, vertical: false)
            .keyboardShortcut(.cancelAction)
            .frame(minHeight: DCTheme.controlHeight)
            .accessibilityIdentifier("addressCancel")

            VoiceEditButton(voice: app.voice, live: app.voice.live)
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .padding(.horizontal, DCTheme.spacingM)
        .padding(.vertical, 6)
        .accessibilityAction(.escape) { closeAddressBar() }
        .onChange(of: addressFocusRequest) {
            addressFocused = true
        }
        .onChange(of: browserAddressFocusRequest) {
            addressFocused = true
        }
        .alert(
            addressError?.title ?? "",
            isPresented: Binding(
                get: { addressError != nil },
                set: { if !$0 { addressError = nil } }
            ),
            presenting: addressError
        ) { _ in
            Button("OK", role: .cancel) {
                DispatchQueue.main.async { addressFocused = true }
            }
        } message: { error in
            Text(error.message)
        }
    }

    private var currentSuggestionRows: [AddressSuggestionRow] {
        guard editState.showsSuggestions else { return [] }
        let tiles = HomeSites.tiles(forums: app.forums, visits: app.siteVisits.shownVisits)
        return AddressSuggestionsBuilder.merging(
            AddressSuggestionsBuilder.rows(
                for: editState.draft,
                context: app.addressInputContext(for: browser),
                tiles: tiles,
                tabs: app.openTabSuggestions(for: editState.draft)
            ),
            bookmarks: editState.bookmarkRows,
            history: editState.historyRows
        )
    }

    private func closeAddressBar() {
        addressFocused = false
        browser.setEditingAddress(false)
        app.router.addressEditRevision &+= 1
    }

    /// Runs the selected suggestion row (default row 1) or the classified action.
    private func commitAddress() {
        guard browser.isEditingAddress else { return }
        let rows = currentSuggestionRows
        if !rows.isEmpty {
            let index = min(max(0, editState.selectedSuggestionIndex ?? 0), rows.count - 1)
            addressFocused = false
            DCHaptics.tap()
            app.performSuggestionRow(rows[index], in: browser, actions: actions)
            return
        }
        let draft = editState.draft
        let context = app.addressInputContext(for: browser)
        if let action = AddressInput.actions(for: draft, context: context).first {
            addressFocused = false
            app.performAddressAction(action, in: browser)
        } else {
            addressError = AddressError(address: draft, hasForum: browser.homeSiteURL != nil)
        }
    }
}

// MARK: - Single Morphing Glass Bar (iPhone & iPad Split)

enum BrowserBarFontMetrics {
    @MainActor
    static func normalSceneWindow() -> UIWindow? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        if let window = scenes
            .flatMap(\.windows)
            .first(where: { !$0.isHidden && $0.windowLevel == .normal }) {
            return window
        }
        return scenes.first?.windows.first(where: { $0.windowLevel == .normal })
    }

    @MainActor
    static func normalSceneSafeAreaBottom() -> CGFloat {
        normalSceneWindow()?.safeAreaInsets.bottom ?? 0
    }

    /// Extra bottom clearance inside safe area so `DockLayer` cards/rows sit above the floating bottom bar.
    /// Driven by `isChromeMinimized` (0.6 / 0.4 hysteresis) so `BrowserContent` does not re-layout per scroll frame.
    @MainActor
    static func bottomDockClearance(
        app: AppModel,
        browser: ForumBrowserModel,
        voice: VoiceController,
        isSplit: Bool,
        position: BrowserBarPosition,
        safeAreaBottom: CGFloat,
        isLandscape: Bool,
        dynamicTypeSize: DynamicTypeSize
    ) -> CGFloat {
        guard !isSplit, position == .bottom, !browser.isEditingAddress else {
            return 0
        }
        if hidesBottomBar(app: app, browser: browser) {
            guard voice.isActive else { return 0 }
            return BrowserBarMorphMetrics.collapsedHeight(collapsedFontSize: collapsedFontSize(for: dynamicTypeSize))
                + BrowserBarMorphMetrics.minimumBottomClearance
        }
        return bottomClearance(
            at: browser.isChromeMinimized ? 1 : 0,
            safeAreaBottom: safeAreaBottom, isLandscape: isLandscape, dynamicTypeSize: dynamicTypeSize
        )
    }

    /// The room a bottom bar takes at progress `effectiveP`, above the safe area.
    static func bottomClearance(
        at effectiveP: CGFloat, safeAreaBottom: CGFloat, isLandscape: Bool, dynamicTypeSize: DynamicTypeSize
    ) -> CGFloat {
        let collapsedFont = collapsedFontSize(for: dynamicTypeSize)
        let barHeight = BrowserBarMorphMetrics.lerp(
            BrowserBarMorphMetrics.expandedHeight(isLandscape: isLandscape),
            BrowserBarMorphMetrics.collapsedHeight(collapsedFontSize: collapsedFont),
            effectiveP
        )
        let bottomEdge = BrowserBarMorphMetrics.bottomEdgeFromScreen(
            safeAreaBottom: safeAreaBottom,
            progress: effectiveP
        )
        return max(0, barHeight + bottomEdge - safeAreaBottom)
    }

    /// The bottom bar gives way to a keyboard that is really on screen over the page; while voice runs, the pill
    /// floats above that keyboard instead. Focus alone doesn't count: a login page focuses its field with no keyboard up.
    @MainActor
    static func hidesBottomBar(app: AppModel, browser: ForumBrowserModel) -> Bool {
        browser.isSystemKeyboardVisible
            && (browser.isPageFormInputFocused || (!app.isAIViewShown && app.rootPresentation == nil))
    }

    private static func cappedCategory(for dynamicTypeSize: DynamicTypeSize) -> UIContentSizeCategory {
        switch dynamicTypeSize {
        case .xSmall: .extraSmall
        case .small: .small
        case .medium: .medium
        case .large: .large
        case .xLarge: .extraLarge
        case .xxLarge: .extraExtraLarge
        case .xxxLarge, .accessibility1, .accessibility2, .accessibility3, .accessibility4, .accessibility5:
            .extraExtraExtraLarge
        @unknown default: .large
        }
    }

    static func expandedFontSize(for dynamicTypeSize: DynamicTypeSize) -> CGFloat {
        let traits = UITraitCollection(preferredContentSizeCategory: cappedCategory(for: dynamicTypeSize))
        return UIFontMetrics(forTextStyle: .subheadline).scaledValue(for: 15, compatibleWith: traits)
    }

    static func collapsedFontSize(for dynamicTypeSize: DynamicTypeSize) -> CGFloat {
        let traits = UITraitCollection(preferredContentSizeCategory: cappedCategory(for: dynamicTypeSize))
        return UIFontMetrics(forTextStyle: .footnote).scaledValue(for: 13, compatibleWith: traits)
    }

    static func measuredWidth(of text: String, fontSize: CGFloat) -> CGFloat {
        guard !text.isEmpty else { return 0 }
        let font = UIFont.systemFont(ofSize: fontSize, weight: .semibold)
        return ceil((text as NSString).size(withAttributes: [.font: font]).width)
    }
}

/// Dedicated iPhone overlay host without split-layout `router` observation or outer `.allowsHitTesting`
/// wrappers so `NavigationStack`'s overlay passes cold-launch taps directly to SwiftUI `Button`s.
private struct PhoneOnlyMorphingBarHost: View {
    @ObservedObject var app: AppModel
    @ObservedObject var browser: ForumBrowserModel
    @ObservedObject var progressModel: BrowserBarProgressModel
    var browserAgent: BrowserAgentSession
    var scriptStore: ScriptStore
    @ObservedObject var voice: VoiceController
    let actions: BrowserActions
    let addressFocusRequest: Int
    let containerWidth: CGFloat
    let safeAreaBottom: CGFloat
    let isLandscape: Bool
    let reduceMotion: Bool
    let reduceTransparency: Bool
    let increasedContrast: Bool

    private var resolvedPosition: BrowserBarPosition {
        app.settings.browserBarPosition.resolved(isSplit: false)
    }

    private var hidesBottomBar: Bool {
        resolvedPosition == .bottom && BrowserBarFontMetrics.hidesBottomBar(app: app, browser: browser)
    }

    var body: some View {
        let position = resolvedPosition
        Group {
            if browser.isEditingAddress {
                Group {
                    if position == .top {
                        VStack(spacing: 0) {
                            AddressEditBar(
                                app: app,
                                browser: browser,
                                actions: actions,
                                addressFocusRequest: addressFocusRequest,
                                browserAddressFocusRequest: browser.addressFocusRequest
                            )
                            Divider()
                        }
                        .background(.bar)
                    } else {
                        AddressEditBar(
                            app: app,
                            browser: browser,
                            actions: actions,
                            addressFocusRequest: addressFocusRequest,
                            browserAddressFocusRequest: browser.addressFocusRequest
                        )
                            .background(.bar)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: position == .top ? .top : .bottom)
            } else if hidesBottomBar, !voice.isActive {
                EmptyView()
            } else {
                // While voice runs its pill stays in sight above the page's keyboard.
                let floats = hidesBottomBar
                PhoneMorphingBar(
                    app: app,
                    browser: browser,
                    browserAgent: browserAgent,
                    scriptStore: scriptStore,
                    voice: voice,
                    actions: actions,
                    position: position,
                    containerWidth: containerWidth,
                    safeAreaBottom: floats ? 0 : safeAreaBottom,
                    isLandscape: isLandscape,
                    progress: floats ? 1 : browser.showsForumsHome ? 0 : min(1, max(0, progressModel.progress)),
                    reduceMotion: reduceMotion && !floats,
                    reduceTransparency: reduceTransparency,
                    increasedContrast: increasedContrast,
                    onEdit: {
                        PerfProbe.mark("addressEdit.tap")
                        browser.expandChrome(deferIfTracking: false)
                        browser.setEditingAddress(true)
                    }
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: position == .top ? .top : .bottom)
                .ignoresSafeArea(floats ? .container : [.container, .keyboard], edges: position == .bottom ? .bottom : [])
            }
        }
    }
}

/// Isolates 120 Hz scroll-progress observation to the floating bar overlay on iPad (both split
/// `width >= 850` and narrow/portrait `width < 850`) while keeping `PhoneMorphingBar` mounted
/// across 850 pt split-layout rotations and centering the bar over the page column in split mode.
private struct PhoneMorphingBarHost: View {
    @ObservedObject var app: AppModel
    @ObservedObject var browser: ForumBrowserModel
    @ObservedObject var progressModel: BrowserBarProgressModel
    @ObservedObject var router: PresentationRouter
    var browserAgent: BrowserAgentSession
    var scriptStore: ScriptStore
    @ObservedObject var voice: VoiceController
    let actions: BrowserActions
    let fallbackSplit: SplitBarContext?
    let addressFocusRequest: Int
    let fallbackWidth: CGFloat
    let safeAreaBottom: CGFloat
    let isLandscape: Bool
    let reduceMotion: Bool
    let reduceTransparency: Bool
    let increasedContrast: Bool
    @AppStorage("dc.assistantPanelWidth") private var storedPanelWidth: Double = 0

    private var liveWidth: CGFloat {
        if router.windowWidth > 0 { return router.windowWidth }
        if let w = BrowserBarFontMetrics.normalSceneWindow()?.bounds.width, w > 0 { return w }
        return fallbackWidth
    }

    private var isSplit: Bool {
        router.splitLayout ?? (liveWidth > 0 ? ContentView.usesSplitLayout(width: liveWidth) : fallbackSplit != nil)
    }

    private var resolvedPosition: BrowserBarPosition {
        isSplit ? .top : app.settings.browserBarPosition.resolved(isSplit: false)
    }

    private var resolvedSplit: SplitBarContext? {
        guard isSplit else { return nil }
        let panelShown = app.showsSplitPanel(forWidth: liveWidth)
        let currentPanelWidth = WorkspaceMetrics.panelWidth(
            preferred: router.splitPanelDragWidth ?? (storedPanelWidth > 0 ? CGFloat(storedPanelWidth) : nil),
            containerWidth: liveWidth
        )
        let columnWidth = panelShown
            ? max(0, liveWidth - currentPanelWidth - WorkspaceMetrics.handleHitWidth)
            : liveWidth
        return SplitBarContext(
            panelShown: panelShown,
            pageColumnWidth: columnWidth,
            togglePanel: fallbackSplit?.togglePanel ?? app.toggleAIView
        )
    }

    private var hidesBottomBar: Bool {
        resolvedPosition == .bottom && !browser.isEditingAddress
            && BrowserBarFontMetrics.hidesBottomBar(app: app, browser: browser)
    }

    @ViewBuilder
    var body: some View {
        let _ = router.splitLayout
        let _ = router.splitPanelMode
        let _ = router.addressEditRevision
        let split = resolvedSplit
        let position = resolvedPosition
        let columnWidth = split?.pageColumnWidth ?? liveWidth
        let liveSafeBottom = BrowserBarFontMetrics.normalSceneSafeAreaBottom()
        let isEditing = browser.isEditingAddress
        let hostAlignment: Alignment = split != nil
            ? .topLeading
            : (position == .top ? .top : .bottom)
        if hidesBottomBar, !voice.isActive {
            EmptyView()
        } else {
            let floats = hidesBottomBar
            PhoneMorphingBar(
                app: app,
                browser: browser,
                browserAgent: browserAgent,
                scriptStore: scriptStore,
                voice: voice,
                actions: actions,
                position: position,
                split: split,
                showsInlineAddressEdit: true,
                addressEditRevision: router.addressEditRevision,
                addressFocusRequest: addressFocusRequest,
                containerWidth: columnWidth,
                safeAreaBottom: floats ? 0 : liveSafeBottom > 0 ? liveSafeBottom : safeAreaBottom,
                isLandscape: isLandscape,
                progress: floats ? 1 : browser.showsForumsHome ? 0 : min(1, max(0, progressModel.progress)),
                reduceMotion: reduceMotion && !floats,
                reduceTransparency: reduceTransparency,
                increasedContrast: increasedContrast,
                onEdit: {
                    PerfProbe.mark("addressEdit.tap")
                    browser.expandChrome(deferIfTracking: false)
                    browser.setEditingAddress(true)
                    router.addressEditRevision &+= 1
                }
            )
            .frame(width: split != nil ? columnWidth : nil)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: hostAlignment)
            .ignoresSafeArea(floats ? .container : [.container, .keyboard], edges: (!isEditing && position == .bottom) ? .bottom : [])
        }
    }
}

/// One glass capsule that morphs smoothly between expanded bar (`p = 0`) and domain pill (`p = 1`).
/// Uses SwiftUI's native animatable layout/effect modifiers (`frame`, `padding`, `opacity`, `scaleEffect`)
/// rather than composite `Animatable` conformance so UIKit-backed `Menu` buttons and accessibility
/// visibility remain live across spring transitions.
struct PhoneMorphingBar: View {
    @ObservedObject var app: AppModel
    @ObservedObject var browser: ForumBrowserModel
    var browserAgent: BrowserAgentSession
    var scriptStore: ScriptStore
    @ObservedObject var voice: VoiceController
    let actions: BrowserActions
    let position: BrowserBarPosition
    var split: SplitBarContext? = nil
    var showsInlineAddressEdit = false
    var addressEditRevision = 0
    var addressFocusRequest = 0
    let containerWidth: CGFloat
    let safeAreaBottom: CGFloat
    let isLandscape: Bool
    var progress: CGFloat
    let reduceMotion: Bool
    let reduceTransparency: Bool
    let increasedContrast: Bool
    let onEdit: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var isSplit: Bool {
        split != nil
    }

    private var isAgentWorking: Bool {
        browserAgent.isRunning || app.activeResearch != nil
    }

    private var scriptBadge: ToolbarScriptBadgeSummary {
        app.toolbarScriptBadgeSummary
    }

    private var domainText: String {
        let host = BrowserAddress.host(browser.currentURL)
        if !host.isEmpty { return host }
        let display = BrowserAddress.display(browser.currentURL)
        return display.isEmpty ? browser.pageTitle : display
    }

    private var isSecurePage: Bool {
        browser.currentURL?.scheme?.lowercased() == "https"
    }

    /// Buttons after the address: a voice slide doesn't start on one.
    private var voiceTrailingButtons: Int {
        if isSplit { return 2 + (app.showsVoiceButton ? 1 : 0) }
        return showsHomeRing || !browser.showsForumsHome ? 2 : 1
    }

    /// An empty tab nothing was asked in has no chat: the ring is there only to talk.
    private var showsHomeRing: Bool {
        browser.currentURL != nil || app.homeHasChat || (!voice.isActive && app.ringFace != .chat)
    }

    /// Opens the chat about the page, from Home over it too, or an empty tab's own. Nil without either and in the
    /// split layout.
    private var openChat: (() -> Void)? {
        guard !isSplit, browser.currentURL != nil || app.homeHasChat else { return nil }
        return {
            if browser.currentURL != nil { browser.hideForumsHome() }
            actions.openAssistant()
        }
    }

    var body: some View {
        let _ = PerfProbe.hit("PhoneMorphingBar.body")
        let _ = addressEditRevision
        let isEditing = showsInlineAddressEdit && browser.isEditingAddress
        let effectiveP: CGFloat = if browser.showsForumsHome {
            0
        } else if reduceMotion {
            browser.isChromeMinimized ? 1 : 0
        } else {
            min(1, max(0, progress))
        }
        if isEditing {
            // One field for both edges: built anew when an iPad turns, it would select what was typed.
            VStack(spacing: 0) {
                AddressEditBar(
                    app: app,
                    browser: browser,
                    actions: actions,
                    addressFocusRequest: addressFocusRequest,
                    browserAddressFocusRequest: browser.addressFocusRequest
                )
                if position == .top { Divider() }
            }
            .background(.bar)
        } else {
            morphingCapsule(at: effectiveP, snapsGeometry: reduceMotion)
                .frame(maxWidth: .infinity, alignment: .center)
                .ignoresSafeArea(.container, edges: position == .bottom ? .bottom : [])
        }
    }

    @ViewBuilder
    private func morphingCapsule(at p: CGFloat, snapsGeometry: Bool = false) -> some View {
        let expandedFont = BrowserBarFontMetrics.expandedFontSize(for: dynamicTypeSize)
        let collapsedFont = BrowserBarFontMetrics.collapsedFontSize(for: dynamicTypeSize)
        let domainWidth = BrowserBarFontMetrics.measuredWidth(of: domainText, fontSize: collapsedFont)

        let expandedW = BrowserBarMorphMetrics.expandedWidth(containerWidth: containerWidth, isSplit: isSplit)
        let collapsedW = BrowserBarMorphMetrics.collapsedWidth(
            domainWidth: domainWidth,
            isAgentWorking: isAgentWorking,
            scriptCount: scriptBadge.count,
            isSplit: isSplit
        )
        let expandedH = BrowserBarMorphMetrics.expandedHeight(isSplit: isSplit, isLandscape: isLandscape)
        let collapsedH = BrowserBarMorphMetrics.collapsedHeight(collapsedFontSize: collapsedFont)

        let barWidth = BrowserBarMorphMetrics.lerp(expandedW, collapsedW, p)
        let barHeight = BrowserBarMorphMetrics.lerp(expandedH, collapsedH, p)
        let outerHPad = BrowserBarMorphMetrics.lerp(6, 3, p)
        let itemGap = BrowserBarMorphMetrics.lerp(2, 0, p)
        let fontSize = BrowserBarMorphMetrics.lerp(expandedFont, collapsedFont, p)

        let bottomOffset = BrowserBarMorphMetrics.bottomEdgeFromScreen(safeAreaBottom: safeAreaBottom, progress: p)
        let topOffset = BrowserBarMorphMetrics.topEdgeFromSafeArea(progress: p, isSplit: isSplit)
        let isCollapsedHalf = !browser.showsForumsHome && p >= 0.5
        let extraHit = isCollapsedHalf ? max(0, BrowserBarMorphMetrics.minHitTargetHeight - barHeight) : 0
        let capsuleAlignment: Alignment = position == .bottom ? .bottom : .top

        // One label for the whole morph: it is never swapped, so a spring across `p = 0.5` carries it along too.
        let textFont = snapsGeometry ? (isCollapsedHalf ? collapsedFont : expandedFont) : fontSize
        let iconWidth: CGFloat = isAgentWorking ? 16 : 13
        let sealWidth = isAgentWorking && scriptBadge.isVisible
            ? BrowserBarMorphMetrics.sealWidth(scriptCount: scriptBadge.count)
            : 0
        let address = BrowserBarMorphMetrics.addressText(
            progress: p,
            expandedWidth: expandedW,
            collapsedWidth: collapsedW,
            expandedTextWidth: domainWidth * expandedFont / collapsedFont,
            isSplit: isSplit,
            showsSplitVoice: app.showsVoiceButton,
            leadingIconWidth: iconWidth,
            sealWidth: sealWidth
        )

        // Keep `expandedMorphItems` permanently mounted inside a single `ZStack` over one
        // continuous glass capsule so UIKit-backed controls (`Menu`, `PhoneAddressTitleButton`)
        // never tear down and recreate mid-spring across `p = 0.5`.
        ZStack(alignment: capsuleAlignment) {
            if browser.showsForumsHome {
                HStack(spacing: itemGap) {
                    homeItems(barHeight: expandedH, fontSize: expandedFont)
                }
                .padding(.horizontal, outerHPad)
                .frame(width: barWidth, height: barHeight)
                .accessibilityElement(children: .contain)
                .accessibilityLabel(Text("Browser bar", comment: "VoiceOver container label of the expanded browser bar"))
                .accessibilityIdentifier("browserBar")
            } else {
                HStack(spacing: itemGap) {
                    expandedMorphItems(
                        p: snapsGeometry ? 0 : p,
                        barHeight: barHeight,
                        collapsedW: collapsedW,
                        fontSize: snapsGeometry ? expandedFont : fontSize,
                        isExpandedHalf: !isCollapsedHalf,
                        sideButtonsHitTarget: !isCollapsedHalf && (snapsGeometry || p < 0.35)
                    )
                }
                .padding(.horizontal, outerHPad)
                .frame(width: barWidth, height: barHeight)
                .accessibilityElement(children: .contain)
                .accessibilityLabel(Text("Browser bar", comment: "VoiceOver container label of the expanded browser bar"))
                .accessibilityIdentifier("browserBar")
                .opacity(isCollapsedHalf ? 0 : 1)
                .allowsHitTesting(!isCollapsedHalf)
                .accessibilityHidden(isCollapsedHalf)

                if isCollapsedHalf {
                    Button {
                        DCHaptics.tap()
                        browser.expandChrome(deferIfTracking: false)
                    } label: {
                        collapsedLoadingLine
                            .padding(.horizontal, outerHPad)
                            .frame(width: barWidth, height: barHeight)
                            .padding(position == .bottom ? .top : .bottom, extraHit)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(collapsedAccessibilityLabel)
                    .accessibilityAddTraits(.isButton)
                    .modifier(HistoryAccessibilityActions(browser: browser, isOn: !isSplit))
                    .accessibilityActions { VoiceBarActions(voice: voice, openChat: openChat) }
                    .accessibilityIdentifier("browserChromeStrip")
                }

                addressLabel(
                    fontSize: textFont,
                    isCollapsed: isCollapsedHalf,
                    iconWidth: iconWidth,
                    sealWidth: sealWidth
                )
                .frame(width: address.maxWidth)
                .offset(x: address.centerX)
                .frame(width: barWidth, height: barHeight)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                // Reduce Motion cross-fades the two end states instead of sliding between them.
                .id(snapsGeometry && isCollapsedHalf)
            }
        }
        .background(alignment: capsuleAlignment) {
            Color.clear
                .frame(width: barWidth, height: barHeight)
                .modifier(
                    PhoneBarGlassSurface(
                        reduceTransparency: reduceTransparency,
                        increasedContrast: increasedContrast
                    )
                )
                .overlay { VoiceBarLight(app: app, live: voice.live, pulse: voice.mood.pulse) }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
        // Voice stands around the bar: an overlay gets the bar's size on every frame and gives none back.
        .overlay(alignment: capsuleAlignment) {
            if position == .bottom {
                Color.clear
                    .frame(width: barWidth, height: barHeight)
                    .overlay(alignment: .top) { WukongPerch(app: app, voice: voice, live: voice.live, isPill: isCollapsedHalf) }
            }
        }
        .overlay(alignment: capsuleAlignment) {
            VoiceBandLayer(
                app: app, voice: voice, live: voice.live,
                isPill: isCollapsedHalf, isSplit: isSplit, isTop: position == .top,
                leadingButtons: isSplit ? 2 : 0,
                trailingButtons: voiceTrailingButtons,
                openChat: openChat
            )
            .frame(width: barWidth, height: barHeight)
        }
        .padding(.bottom, position == .bottom ? bottomOffset : 0)
        .padding(.top, position == .top ? topOffset : 0)
    }

    @ViewBuilder
    private func homeItems(barHeight: CGFloat, fontSize: CGFloat) -> some View {
        let fieldFill = BrowserBarMorphMetrics.addressFieldFillOpacity(
            progress: 0,
            isDark: colorScheme == .dark
        )
        let visualFieldHeight = max(30, barHeight - ((!isSplit && isLandscape) ? 12 : 14))
        let rowHeight = max(DCTheme.controlHeight, visualFieldHeight)
        let maxFieldWidth: CGFloat = isSplit ? BrowserBarMorphMetrics.maxBarWidth : .infinity

        if isSplit {
            PhoneBackButton(browser: browser, isActive: true)
                .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)
            PhoneForwardButton(browser: browser)
        }
        HStack(spacing: 0) {
            ForumMenuButton(
                app: app,
                browser: browser,
                actions: actions,
                avatarSize: (!isSplit && isLandscape) ? 22 : 26,
                standsForBack: !isSplit
            )
            .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)

            PhoneAddressTitleButton(
                domainText: "",
                placeholder: String(localized: "Search or enter address", comment: "Home address field placeholder"),
                fullAddressDisplay: "",
                isSecurePage: false,
                fontSize: fontSize,
                minHeight: rowHeight,
                isActive: true,
                onEdit: onEdit
            )
            .modifier(HistoryAccessibilityActions(browser: browser, isOn: !isSplit))
            .frame(maxWidth: .infinity, minHeight: rowHeight)
        }
        .frame(maxWidth: maxFieldWidth, minHeight: rowHeight, maxHeight: rowHeight)
        .background {
            Capsule()
                .fill(DCTheme.ink.opacity(fieldFill))
                .frame(height: visualFieldHeight)
        }
        .contentShape(Capsule())
        .frame(maxWidth: .infinity, minHeight: rowHeight, maxHeight: rowHeight)

        BrowserTabsButton(app: app)
            .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)
        if let split {
            if app.showsVoiceButton {
                VoiceBarButton(voice: voice, live: voice.live)
            }
            SplitPanelToggle(app: app, isShown: split.panelShown, action: split.togglePanel)
        } else {
            if showsHomeRing {
                PhoneAIButton(
                    app: app,
                    voice: app.voice,
                    router: app.router,
                    podcast: app.podcast,
                    isAvailable: openChat != nil && !app.router.isTabOverviewPresented,
                    pullsDown: position == .top,
                    onOpen: { openChat?() }
                )
            }
        }
    }

    @ViewBuilder
    private func expandedMorphItems(
        p: CGFloat,
        barHeight: CGFloat,
        collapsedW: CGFloat,
        fontSize: CGFloat,
        isExpandedHalf: Bool,
        sideButtonsHitTarget: Bool
    ) -> some View {
        let btnOpacity = BrowserBarMorphMetrics.sideButtonOpacity(progress: p)
        let btnScale = BrowserBarMorphMetrics.sideButtonScale(progress: p)
        let slotWidth = BrowserBarMorphMetrics.sideButtonSlotWidth(progress: p)
        let fieldFill = BrowserBarMorphMetrics.addressFieldFillOpacity(
            progress: p,
            isDark: colorScheme == .dark
        )
        let visualFieldHeight = max(30, barHeight - BrowserBarMorphMetrics.lerp((!isSplit && isLandscape) ? 12 : 14, 2, p))
        let rowHeight = isExpandedHalf ? max(DCTheme.controlHeight, visualFieldHeight) : visualFieldHeight
        let maxFieldWidth: CGFloat = isSplit
            ? BrowserBarMorphMetrics.lerp(BrowserBarMorphMetrics.maxBarWidth, collapsedW, p)
            : .infinity

        if isExpandedHalf, isSplit {
            PhoneBackButton(browser: browser, isActive: isExpandedHalf)
                .scaleEffect(btnScale)
                .opacity(btnOpacity)
                .frame(width: slotWidth, height: DCTheme.controlHeight)
                .allowsHitTesting(sideButtonsHitTarget)

            PhoneForwardButton(browser: browser)
                .scaleEffect(btnScale)
                .opacity(btnOpacity)
                .frame(width: slotWidth, height: DCTheme.controlHeight)
                .allowsHitTesting(sideButtonsHitTarget)
        }

        HStack(spacing: 0) {
            if isExpandedHalf {
                ForumMenuButton(
                    app: app,
                    browser: browser,
                    actions: actions,
                    avatarSize: (!isSplit && isLandscape) ? 22 : 26,
                    standsForBack: !isSplit
                )
                .scaleEffect(btnScale)
                .opacity(btnOpacity)
                .frame(width: slotWidth, height: DCTheme.controlHeight)
                .allowsHitTesting(sideButtonsHitTarget)
            }

            PhoneAddressTitleButton(
                domainText: domainText,
                fullAddressDisplay: BrowserAddress.display(browser.currentURL),
                isSecurePage: isSecurePage,
                fontSize: fontSize,
                minHeight: rowHeight,
                isActive: isExpandedHalf,
                onEdit: onEdit
            )
            .modifier(HistoryAccessibilityActions(browser: browser, isOn: !isSplit))
            .frame(maxWidth: .infinity, minHeight: rowHeight)

            if isExpandedHalf {
                PhoneReloadButton(browser: browser)
                    .scaleEffect(btnScale)
                    .opacity(btnOpacity)
                    .frame(width: slotWidth, height: DCTheme.controlHeight)
                    .allowsHitTesting(sideButtonsHitTarget)
            }
        }
        .frame(maxWidth: maxFieldWidth, minHeight: rowHeight, maxHeight: rowHeight)
        .background {
            if isExpandedHalf, fieldFill > 0.001 {
                Capsule()
                    .fill(DCTheme.ink.opacity(fieldFill))
                    .frame(height: visualFieldHeight)
            }
        }
        .overlay(alignment: .bottom) {
            if isExpandedHalf {
                LoadingLine(model: browser.loadProgressModel, isLoading: browser.isLoading)
                    .padding(.horizontal, 16)
                    .padding(.bottom, max(0, (rowHeight - visualFieldHeight) / 2) + 2)
            }
        }
        .contentShape(Capsule())
        .frame(maxWidth: .infinity, minHeight: rowHeight, maxHeight: rowHeight)

        if isExpandedHalf {
            BrowserTabsButton(app: app, isActive: isExpandedHalf && sideButtonsHitTarget)
                .frame(width: slotWidth, height: DCTheme.controlHeight)
                .scaleEffect(btnScale)
                .opacity(btnOpacity)
                .allowsHitTesting(sideButtonsHitTarget)

            if let split {
                if app.showsVoiceButton {
                    VoiceBarButton(voice: voice, live: voice.live)
                        .scaleEffect(btnScale)
                        .opacity(btnOpacity)
                        .frame(width: slotWidth, height: DCTheme.controlHeight)
                        .allowsHitTesting(sideButtonsHitTarget)
                }
                SplitPanelToggle(app: app, isShown: split.panelShown, action: split.togglePanel)
                    .scaleEffect(btnScale)
                    .opacity(btnOpacity)
                    .frame(width: slotWidth, height: DCTheme.controlHeight)
                    .allowsHitTesting(sideButtonsHitTarget)
            } else {
                PhoneAIButton(
                    app: app,
                    voice: app.voice,
                    router: app.router,
                    podcast: app.podcast,
                    isAvailable: app.isDrawerAvailable && browser.currentURL != nil,
                    pullsDown: position == .top,
                    onOpen: actions.openAssistant
                )
                .scaleEffect(btnScale)
                .opacity(btnOpacity)
                .frame(width: slotWidth, height: DCTheme.controlHeight)
                .allowsHitTesting(sideButtonsHitTarget)
            }
        }
    }

    /// The address text, with the lock, globe or Agent ring and the scripts seal hanging off it in the pill.
    private func addressLabel(fontSize: CGFloat, isCollapsed: Bool, iconWidth: CGFloat, sealWidth: CGFloat) -> some View {
        Text(verbatim: domainText)
            .font(.system(size: fontSize, weight: .semibold))
            .foregroundStyle(DCTheme.ink)
            .lineLimit(1)
            .truncationMode(.middle)
            .overlay(alignment: .leading) {
                if isCollapsed {
                    Group {
                        if isAgentWorking {
                            DCAgentRing(state: .working, size: 16, lineWidth: 2.5, panelVisible: app.isAIViewShown)
                        } else {
                            Image(systemName: isSecurePage ? "lock.fill" : "globe")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(DCTheme.inkMuted)
                        }
                    }
                    .frame(width: iconWidth)
                    .offset(x: -(iconWidth + 6))
                }
            }
            .overlay(alignment: .trailing) {
                if isCollapsed, sealWidth > 0 {
                    CollapsedScriptsSeal(summary: scriptBadge)
                        .frame(width: sealWidth)
                        .offset(x: sealWidth + 6)
                }
            }
    }

    private var collapsedLoadingLine: some View {
        LoadingLine(model: browser.loadProgressModel, isLoading: browser.isLoading)
            .padding(.horizontal, 12)
            .padding(.bottom, 1)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
    }

    private var collapsedAccessibilityLabel: Text {
        let host = BrowserAddress.host(browser.currentURL)
        if isAgentWorking {
            if host.isEmpty {
                return Text("Show browser bar, Agent working", comment: "Collapsed browser pill accessibility label while the Agent is working and no host is shown")
            }
            return Text("Show browser bar, \(host), Agent working", comment: "Collapsed browser pill accessibility label while the Agent is working; placeholder is the website domain")
        }
        if host.isEmpty {
            return Text("Show browser bar")
        }
        return Text("Show browser bar, \(host)", comment: "Collapsed browser pill accessibility label; placeholder is the website domain")
    }
}

/// Glass capsule material: Liquid Glass on iOS 26+, `.bar` material below, solid `surface` + `borderStrong`
/// when Reduce Transparency or Increase Contrast is enabled.
struct PhoneBarGlassSurface: ViewModifier {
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

/// VoiceOver's way back and forward where the bar has no Back button; no action without a page to go to.
private struct HistoryAccessibilityActions: ViewModifier {
    @ObservedObject var browser: ForumBrowserModel
    let isOn: Bool

    func body(content: Content) -> some View {
        content.accessibilityActions {
            if isOn, browser.canNavigateBack {
                Button("Back") { browser.navigateBack() }
            }
            if isOn, browser.canNavigateForward {
                Button("Forward") { browser.goForward() }
            }
        }
    }
}

/// The iPad split bar's Back button, UIKit-backed: short tap navigates back immediately without menu delay,
/// long press presents the Back/Forward history menu (including Forward even when
/// `canNavigateBack` is false), and at accessibility Dynamic Type sizes long press shows
/// the system Large Content Viewer.
struct PhoneBackButton: UIViewRepresentable {
    @ObservedObject var browser: ForumBrowserModel
    var isActive: Bool = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
        let canBack = browser.canNavigateBack
        let canForward = browser.canNavigateForward
        let reduceMotion = reduceMotion
        view.browser = browser
        view.canNavigateBack = canBack
        view.onBack = { [weak browser] in
            guard let browser, browser.canNavigateBack else { return }
            withAnimation(DCMotion.respecting(reduceMotion)) {
                browser.navigateBack()
            }
        }
        view.isHidden = !isActive
        view.isUserInteractionEnabled = isActive
        view.isAccessibilityElement = isActive
        view.accessibilityElementsHidden = !isActive
        view.iconView.tintColor = UIColor(canBack ? DCTheme.ink : DCTheme.inkFaint)
        let backLabel = String(localized: "Back")
        view.accessibilityLabel = backLabel
        view.largeContentTitle = backLabel
        view.accessibilityTraits = canBack ? .button : [.button, .notEnabled]
        view.accessibilityHint = (canBack || canForward)
            ? String(localized: "Touch and hold for history", comment: "Accessibility hint on the Back button when back or forward history is available")
            : nil
        if canForward {
            view.accessibilityCustomActions = [
                UIAccessibilityCustomAction(name: String(localized: "Forward")) { [weak browser] _ in
                    guard let browser, browser.canNavigateForward else { return false }
                    browser.goForward()
                    return true
                }
            ]
        } else {
            view.accessibilityCustomActions = nil
        }
    }

    final class ControlView: DCFocusableControl, UIGestureRecognizerDelegate, UILargeContentViewerInteractionDelegate {
        let iconView = UIImageView()
        weak var browser: ForumBrowserModel?
        var canNavigateBack = false
        override var isInteractive: Bool { canNavigateBack }
        override func activateFromKeyboard() { onBack?() }
        var onBack: (() -> Void)?
        private var isTapCandidate = false
        private var didTriggerForActiveTouch = false
        private var isShowingLargeContent = false

        override init(frame: CGRect) {
            super.init(frame: frame)
            backgroundColor = .clear
            isUserInteractionEnabled = true
            isAccessibilityElement = true
            accessibilityIdentifier = "browserBack"

            showsLargeContentViewer = true
            scalesLargeContentImage = true
            largeContentImage = UIImage(systemName: "chevron.backward")
            let lcvInteraction = UILargeContentViewerInteraction(delegate: self)
            addInteraction(lcvInteraction)
            lcvInteraction.gestureRecognizerForExclusionRelationship.addTarget(
                self,
                action: #selector(handleLargeContentGesture(_:))
            )

            let config = UIImage.SymbolConfiguration(pointSize: 18, weight: .semibold)
            iconView.image = UIImage(systemName: "chevron.backward", withConfiguration: config)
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
            if item as AnyObject === self, bounds.contains(point), canNavigateBack {
                onBack?()
            }
        }

        @objc private func handleTap(_ recognizer: UITapGestureRecognizer) {
            guard recognizer.state == .ended, !didTriggerForActiveTouch, !isShowingLargeContent else { return }
            didTriggerForActiveTouch = true
            isTapCandidate = false
            if canNavigateBack { onBack?() }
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
                && canNavigateBack
                && (touches.first.map { bounds.insetBy(dx: -16, dy: -16).contains($0.location(in: self)) } ?? false)
            isTapCandidate = false
            super.touchesEnded(touches, with: event)
            if shouldTrigger {
                didTriggerForActiveTouch = true
                onBack?()
            }
        }

        override func accessibilityActivate() -> Bool {
            guard canNavigateBack else { return false }
            onBack?()
            return true
        }

        override func contextMenuInteraction(
            _ interaction: UIContextMenuInteraction,
            configurationForMenuAtLocation location: CGPoint
        ) -> UIContextMenuConfiguration? {
            guard !UILargeContentViewerInteraction.isEnabled else { return nil }
            return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
                self?.makeHistoryMenu()
            }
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

        @MainActor
        private func makeHistoryMenu() -> UIMenu {
            guard let browser else {
                return UIMenu(children: [])
            }
            var children: [UIMenuElement] = []
            for (title, pages, symbol) in [
                (String(localized: "Forward"), Array(browser.pagesAfter.reversed()), "chevron.forward"),
                (String(localized: "Back"), browser.pagesBefore, "chevron.backward"),
            ] where !pages.isEmpty {
                children.append(
                    UIMenu(title: title, options: .displayInline, children: pages.map { page in
                        UIAction(title: page.title, subtitle: page.address, image: UIImage(systemName: symbol)) { [weak browser] _ in
                            browser?.open(page)
                        }
                    })
                )
            }
            if children.isEmpty {
                children.append(
                    UIAction(
                        title: String(
                            localized: "No history yet",
                            comment: "Browser bar Back button history menu with no pages to go back or forward to"
                        ),
                        attributes: .disabled
                    ) { _ in }
                )
            }
            return UIMenu(children: children)
        }
    }
}

private struct PhoneForwardButton: View {
    @ObservedObject var browser: ForumBrowserModel

    private var isEnabled: Bool { browser.canNavigateForward }

    var body: some View {
        Button {
            DCHaptics.tap()
            browser.goForward()
        } label: {
            Image(systemName: "chevron.forward")
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(isEnabled ? DCTheme.ink : DCTheme.inkFaint)
                .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(DCIconButtonStyle(cornerRadius: DCTheme.radiusMd))
        .disabled(!isEnabled)
        .accessibilityLabel("Forward")
        .accessibilityShowsLargeContentViewer {
            Label("Forward", systemImage: "chevron.forward")
        }
        .accessibilityIdentifier("browserForward")
    }
}

private struct PhoneReloadButton: View {
    @ObservedObject var browser: ForumBrowserModel

    private var isStopping: Bool {
        browser.isLoading && !browser.showsForumsHome
    }

    private var isEnabled: Bool {
        isStopping || browser.currentURL != nil
    }

    var body: some View {
        Button {
            DCHaptics.tap()
            if isStopping {
                browser.stopLoading()
            } else {
                browser.reload()
            }
        } label: {
            Image(systemName: isStopping ? "xmark" : "arrow.clockwise")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(isEnabled ? DCTheme.ink : DCTheme.inkFaint)
                .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(DCIconButtonStyle(cornerRadius: DCTheme.radiusMd))
        .disabled(!isEnabled)
        .accessibilityLabel(isStopping ? Text("Stop loading") : Text("Reload"))
        .accessibilityShowsLargeContentViewer {
            Label(
                isStopping ? "Stop loading" : "Reload",
                systemImage: isStopping ? "xmark" : "arrow.clockwise"
            )
        }
        .accessibilityIdentifier("browserReload")
    }
}

private struct CollapsedScriptsSeal: View {
    let summary: ToolbarScriptBadgeSummary

    private var fill: Color {
        if !summary.isGlobalEnabled { return DCTheme.inkMuted }
        return summary.errorCount > 0 ? DCTheme.cinnabar : DCTheme.ink
    }

    private var foreground: Color {
        summary.errorCount > 0 && summary.isGlobalEnabled ? DCTheme.onCinnabar : DCTheme.ground
    }

    var body: some View {
        Text(verbatim: "\(summary.count)")
            .font(.system(size: 11, weight: .bold).monospacedDigit())
            .foregroundStyle(foreground)
            .padding(.horizontal, 5)
            .frame(minWidth: 18, minHeight: 18)
            .background(fill, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            .accessibilityHidden(true)
    }
}

/// Address button inside the expanded address field. It draws only Home's placeholder (the page's domain is
/// `PhoneMorphingBar.addressLabel`, above it):
/// tap (or VoiceOver activate) to edit the full address, and Large Content Viewer at
/// accessibility Dynamic Type sizes.
private struct PhoneAddressTitleButton: View {
    let domainText: String
    var placeholder: String = ""
    let fullAddressDisplay: String
    let isSecurePage: Bool
    let fontSize: CGFloat
    let minHeight: CGFloat
    let isActive: Bool
    let onEdit: () -> Void

    private var accessibilityLabelText: Text {
        if domainText.isEmpty {
            return Text("Address field", comment: "Expanded browser bar address button when no domain is loaded")
        }
        return Text("Address field: \(domainText)", comment: "Expanded browser bar address button; placeholder is the website domain")
    }

    private var accessibilityValueString: String {
        (!fullAddressDisplay.isEmpty && fullAddressDisplay != domainText) ? fullAddressDisplay : ""
    }

    var body: some View {
        Button {
            DCHaptics.tap()
            onEdit()
        } label: {
            HStack(spacing: 0) {
                if domainText.isEmpty, !placeholder.isEmpty {
                    Text(verbatim: placeholder)
                        .font(.system(size: fontSize, weight: .regular))
                        .foregroundStyle(DCTheme.inkFaint)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 2)
            .frame(maxWidth: .infinity, minHeight: minHeight, maxHeight: minHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(DCIconButtonStyle(cornerRadius: DCTheme.radiusMd))
        .allowsHitTesting(isActive)
        .accessibilityHidden(!isActive)
        .accessibilityLabel(accessibilityLabelText)
        .accessibilityValue(Text(verbatim: accessibilityValueString))
        .accessibilityShowsLargeContentViewer {
            Label {
                if domainText.isEmpty {
                    Text("Address field", comment: "Expanded browser bar address button when no domain is loaded")
                } else {
                    Text(verbatim: domainText)
                }
            } icon: {
                Image(systemName: isSecurePage ? "lock.fill" : "globe")
            }
        }
        .accessibilityIdentifier("browserTitle")
    }
}

/// Ad blocking on the current site, for This page and the forum menu.
@MainActor
struct SiteBlocking {
    let app: AppModel
    let url: URL?

    var status: ContentBlockingStatus { app.contentBlockingStatus(for: url) }

    var statusTitle: String {
        switch status {
        case .off: String(localized: "Ad blocking is off")
        case .blocking(let ads, _):
            ads ? String(localized: "Ads blocked on this site") : String(localized: "Trackers blocked on this site")
        case .allowedSite: String(localized: "Ads allowed on this site")
        case .signInPage: String(localized: "Nothing blocked on sign-in pages")
        }
    }

    var symbol: String {
        switch status {
        case .blocking: "shield.lefthalf.filled"
        case .off: "shield"
        case .allowedSite, .signInPage: "shield.slash"
        }
    }

    var tint: Color {
        if case .blocking = status { return DCTheme.success }
        return .secondary
    }

    /// Allow / block ads on the current site (nil when it doesn't apply).
    var toggle: (title: String, systemImage: String, action: () -> Void)? {
        guard let host = url?.host.flatMap(ContentBlockingRules.normalizedHost) else { return nil }
        let app = app, url = url
        switch status {
        case .blocking:
            return (String(localized: "Allow ads on \(host)", comment: "Menu item; the placeholder is a website host"), "shield.slash", {
                DCHaptics.tap()
                app.setAdsAllowed(true, on: url)
            })
        case .allowedSite:
            return (String(localized: "Block ads on \(host)", comment: "Menu item; the placeholder is a website host"), "shield.lefthalf.filled", {
                DCHaptics.tap()
                app.setAdsAllowed(false, on: url)
            })
        case .off, .signInPage:
            return nil
        }
    }

    /// The forum menu's "Block Ads on This Site" switch: on while this page
    /// is filtered. Turning it on with blocking off turns blocking on.
    var isBlockingHere: Binding<Bool>? {
        guard url?.host.flatMap(ContentBlockingRules.normalizedHost) != nil, status != .signInPage else { return nil }
        let app = app, url = url, status = status
        return Binding(
            get: { if case .blocking = status { return true } else { return false } },
            set: { blocks in
                DCHaptics.tap()
                if blocks {
                    app.setAdsAllowed(false, on: url)
                    if status == .off { app.turnOnContentBlocking() }
                } else {
                    app.setAdsAllowed(true, on: url)
                }
            }
        )
    }
}

/// The address-bar menu's app-link entries for the current site: the
/// per-site switch and "Open in app" (https pages).
struct AppLinkMenuItems: View {
    @ObservedObject var app: AppModel
    @ObservedObject var browser: ForumBrowserModel
    let url: URL?

    var body: some View {
        if let host = url?.host.flatMap(ContentBlockingRules.normalizedHost) {
            Toggle(isOn: Binding(
                get: { app.opensApps(on: url) },
                set: { DCHaptics.tap(); app.setOpensApps($0, on: url) }
            )) {
                Label("Open links in apps on this site", systemImage: "arrow.up.forward.app")
            }
            .accessibilityIdentifier("menuToggleAppLinksOnSite")
            .accessibilityHint(host)
            if url?.scheme?.lowercased() == "https" {
                Button {
                    DCHaptics.tap()
                    browser.openCurrentPageInApp()
                } label: {
                    Label("Open in app", systemImage: "arrow.up.forward.app.fill")
                }
                .accessibilityIdentifier("menuOpenInApp")
            }
        }
    }
}

/// The site submenu's layout and text size rows (design-desktop-site-text-size.md §3): Request
/// Desktop Site (iPad: Request Mobile Site) and Text Size, both per site.
struct SiteViewMenuItems: View {
    @ObservedObject var app: AppModel
    @ObservedObject var browser: ForumBrowserModel
    let url: URL?

    private var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    var body: some View {
        if let host = url?.host.flatMap(ContentBlockingRules.normalizedHost) {
            Section {
                Toggle(isOn: Binding(
                    get: { app.siteView(for: url).flipsContentMode },
                    set: { DCHaptics.tap(); app.setDesktop($0 != isPad, on: url); browser.reload() }
                )) {
                    if isPad {
                        Label("Request Mobile Site", systemImage: "iphone")
                    } else {
                        Label("Request Desktop Site", systemImage: "desktopcomputer")
                    }
                }
                .accessibilityIdentifier("menuToggleDesktopSite")
                .accessibilityHint(host)
                let percent = app.siteView(for: url).textPercent
                Menu {
                    Picker("Text Size", selection: Binding(
                        get: { percent },
                        set: { app.setTextPercent($0, on: url); browser.applyPageZoom() }
                    )) {
                        ForEach(SiteViewPolicy.presets, id: \.self) { Text(Double($0) / 100, format: .percent).tag($0) }
                    }
                } label: {
                    Text("Text Size")
                    Text(Double(percent) / 100, format: .percent)
                    Image(systemName: "textformat.size")
                }
                .accessibilityIdentifier("menuTextSize")
            }
        }
    }
}

// MARK: - AI button

/// The gold ring (`RingFace`): with a microphone inside a tap talks, empty it opens the chat, struck out it says why
/// voice can't start. Pulled up (down with the bar on top) it always opens the chat. While voice runs the ring is
/// around the bar and its place is the chat's button.
struct PhoneAIButton: View {
    /// The Agent's mark in the bar: an open gold ring of `ring-width`.
    static let ringSize: CGFloat = 40
    @ObservedObject var app: AppModel
    @ObservedObject var voice: VoiceController
    /// The layer's inputs, for the dot.
    @ObservedObject var router: PresentationRouter
    @ObservedObject var podcast: PodcastController
    /// There is a chat to open.
    let isAvailable: Bool
    let pullsDown: Bool
    let onOpen: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var browserAgent: BrowserAgentSession { app.browserAgent }
    private var showsNewRepliesDot: Bool { app.showsNewRepliesDot }

    private func open() {
        router.ringTipDone()
        onOpen()
    }

    private func tap() {
        if voice.isActive { open() } else { app.tapRing(openChat: open) }
    }

    private func accessibilityValueText(_ state: AgentRingState, _ face: RingFace) -> Text {
        var parts: [String] = []
        if !voice.isActive {
            switch face {
            case .blocked(.microphoneDenied): parts.append(String(localized: "Microphone off", comment: "Accessibility value of the gold ring: iOS Settings has the microphone off for the app"))
            case .blocked(.dailyLimit): parts.append(String(localized: "Today’s minutes are used up", comment: "Accessibility value of the gold ring: the daily voice limit is reached"))
            case .talk, .chat: break
            }
            if voice.isResting { parts.append(VoiceRest.accessibilityValue) }
        }
        if let stateWord = state.accessibilityValue {
            parts.append(stateWord)
        }
        if showsNewRepliesDot {
            parts.append(String(localized: "New replies", comment: "Accessibility value of the iPhone AI button while its dot says the topic has new replies"))
        }
        return Text(verbatim: parts.joined(separator: ", "))
    }

    /// Says what a tap does.
    private func label(_ face: RingFace) -> Text {
        if voice.isActive { return Text("Open chat", comment: "Browser bar button in the Agent ring's place while voice runs") }
        return face == .chat
            ? Text("Chat", comment: "Browser menu row and the edge that follows the finger: the chat with the Agent")
            : Text("Start talking", comment: "Browser bar: the gold ring with a microphone inside; a tap starts voice")
    }

    private func symbol(_ face: RingFace) -> String? {
        if voice.isActive { return "bubble.left" }
        switch face {
        case .talk: return "mic"
        case .blocked: return "mic.slash"
        case .chat: return nil
        }
    }

    private func ringVisual(_ state: AgentRingState, symbol: String?) -> some View {
        ZStack {
            if !voice.isActive {
                DCAgentRing(
                    // The ring's middle is taken: what the Agent wants to say goes to the corner.
                    state: symbol == nil || state == .working || state == .unavailable ? state : .idle,
                    size: Self.ringSize,
                    lineWidth: DCTheme.ringWidth,
                    panelVisible: app.isAIViewShown
                )
            }
            if let symbol {
                Image(systemName: symbol)
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(state == .unavailable ? DCTheme.inkFaint : DCTheme.ink)
            }
        }
        .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)
        .overlay(alignment: .topTrailing) {
            if symbol != nil, let mark = AgentCornerMark(state) {
                mark
            } else if showsNewRepliesDot {
                NewRepliesDot()
            }
        }
        .contentShape(Circle())
    }

    var body: some View {
        let face = app.ringFace
        let isEnabled = isAvailable || (!voice.isActive && face != .chat)
        let state = app.agentRingState(isAvailable: isEnabled)
        let symbol = symbol(face)
        Button {
            guard isEnabled else { return }
            tap()
        } label: {
            ringVisual(state, symbol: symbol)
        }
        .buttonStyle(
            PhoneAIButtonStyle(
                isEnabled: isEnabled,
                chatAvailable: isAvailable,
                pullsDown: pullsDown,
                reduceMotion: reduceMotion,
                onTouchDown: {
                    DCHaptics.tap()
                    PerfProbe.mark("haptic.done")
                },
                onPull: { app.ringPull.show($0, reduceMotion: reduceMotion) },
                onOpenChat: open
            )
        )
        .accessibilityRemoveTraits(isEnabled ? [] : .isButton)
        .modifier(LargeContent(isOn: dynamicTypeSize.isAccessibilitySize, label: label(face), symbol: symbol ?? "circle"))
        .accessibilityLabel(label(face))
        .accessibilityValue(accessibilityValueText(state, face))
        .accessibilityActions {
            if browserAgent.isRunning {
                Button("Stop agent") { browserAgent.stop() }
            }
            if voice.isActive {
                VoiceBarActions(voice: voice)
            } else if isAvailable, face != .chat {
                Button("Open chat") { open() }
            }
        }
        .accessibilityIdentifier("aiButton")
    }

    private struct LargeContent: ViewModifier {
        let isOn: Bool
        let label: Text
        let symbol: String

        func body(content: Content) -> some View {
            if isOn {
                content.accessibilityShowsLargeContentViewer {
                    Label { label } icon: { Image(systemName: symbol) }
                }
            } else {
                content
            }
        }
    }
}

/// The Agent waits, has answered or stopped, on the ring's corner while a microphone or the chat's bubble is inside.
private struct AgentCornerMark: View {
    private let symbol: String
    private let isWarning: Bool

    init?(_ state: AgentRingState) {
        switch state {
        case .needsYou: symbol = "questionmark"
        case .done: symbol = "checkmark"
        case .failed: symbol = "exclamationmark"
        case .idle, .working, .unavailable: return nil
        }
        isWarning = state == .failed
    }

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 9, weight: .heavy))
            .foregroundStyle(isWarning ? DCTheme.surface : DCTheme.onGold)
            .frame(width: 16, height: 16)
            .background(isWarning ? DCTheme.warning : DCTheme.gold, in: Circle())
            .overlay { Circle().stroke(DCTheme.surface, lineWidth: 1.5) }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

/// Dims and shrinks the ring at touch-down, and tells a tap from a pull (`RingPull`). There is no wait for a second
/// tap or a long press: a tap acts when the finger lifts.
private struct PhoneAIButtonStyle: PrimitiveButtonStyle {
    let isEnabled: Bool
    let chatAvailable: Bool
    let pullsDown: Bool
    let reduceMotion: Bool
    let onTouchDown: @MainActor () -> Void
    let onPull: @MainActor (RingPull?) -> Void
    let onOpenChat: @MainActor () -> Void

    @Environment(\.isFocused) private var isFocused
    @State private var isPressing = false

    func makeBody(configuration: Configuration) -> some View {
        let pressed = isEnabled && isPressing
        configuration.label
            .hoverEffect(.highlight)
            .dcFocusRing(isFocused, cornerRadius: DCTheme.controlHeight / 2)
            .opacity(pressed ? 0.65 : 1)
            .scaleEffect(pressed && !reduceMotion ? 0.92 : 1)
            .animation(reduceMotion ? nil : DCMotion.press, value: pressed)
            .overlay {
                RingFingerWatcher(
                    makePull: { RingPull(startToBottomEdge: $0, pullsDown: pullsDown, chatAvailable: chatAvailable) },
                    onTouchDown: {
                        guard isEnabled else { return }
                        isPressing = true
                        onTouchDown()
                    },
                    onMove: { pull, reached in
                        if pull.phase != .still { isPressing = false }
                        if reached { DCHaptics.tap() }
                        onPull(pull)
                    },
                    onEnd: { outcome in
                        isPressing = false
                        onPull(nil)
                        guard isEnabled else { return }
                        switch outcome {
                        case .tap: configuration.trigger()
                        case .openChat: onOpenChat()
                        case .nothing: break
                        }
                    }
                )
            }
    }
}

/// Follows one finger from the first `touchesBegan`, without delaying or cancelling any other gesture. When iOS takes
/// the touch (the way to the Home Screen, a call), it ends as nothing.
private struct RingFingerWatcher: UIViewRepresentable {
    let makePull: @MainActor (_ startToBottomEdge: CGFloat) -> RingPull
    let onTouchDown: @MainActor () -> Void
    let onMove: @MainActor (RingPull, _ reachedOpening: Bool) -> Void
    let onEnd: @MainActor (RingPull.Outcome) -> Void

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.backgroundColor = .clear
        let recognizer = Recognizer()
        recognizer.watcher = self
        view.addGestureRecognizer(recognizer)
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        for case let recognizer as Recognizer in uiView.gestureRecognizers ?? [] { recognizer.watcher = self }
    }

    private final class Recognizer: UIGestureRecognizer {
        var watcher: RingFingerWatcher?
        private weak var touch: UITouch?
        private var finger: RingFinger?
        private var pose: WindowPose { WindowPose(of: view) }

        override init(target: Any? = nil, action: Selector? = nil) {
            super.init(target: target, action: action)
            cancelsTouchesInView = false
            delaysTouchesBegan = false
            delaysTouchesEnded = false
        }

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            guard finger == nil, let touch = touches.first, let watcher else { return }
            PerfProbe.touchDown(at: touch.timestamp)
            self.touch = touch
            let start = touch.location(in: nil)
            let toBottomEdge = pose.size.height - start.y
            finger = RingFinger(at: start, time: touch.timestamp, pose: pose, pull: watcher.makePull(toBottomEdge))
            watcher.onTouchDown()
        }

        override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
            guard let touch, touches.contains(touch), finger != nil else { return }
            let reached = finger?.move(to: touch.location(in: nil), time: touch.timestamp, pose: pose) ?? false
            if let pull = finger?.pull { watcher?.onMove(pull, reached) }
        }

        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
            guard let touch, touches.contains(touch), var finger else { return }
            self.finger = nil
            let outcome = finger.lift(at: touch.location(in: nil), time: touch.timestamp, pose: pose)
            state = .failed
            watcher?.onEnd(outcome)
        }

        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
            guard finger != nil else { return }
            finger = nil
            state = .failed
            watcher?.onEnd(.nothing)
        }

        override func reset() {
            super.reset()
            finger = nil
        }

        override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }
        override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }
    }
}

/// The AI button's (or panel toggle's) dot: the topic has new replies
/// (`AppModel.showsNewRepliesDot`). Gold per design system ("New" and "unread" are gold, never cinnabar).
struct NewRepliesDot: View {
    var body: some View {
        Circle()
            .fill(DCTheme.gold)
            .frame(width: 8, height: 8)
            .padding(8)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

// MARK: - Forum menu

/// The page menu button (ellipsis); its menu (design-page-menu.md): this site, page
/// navigation with the one Home, page actions and the library.
struct ForumMenuButton: View {
    @ObservedObject var app: AppModel
    @ObservedObject var browser: ForumBrowserModel
    let actions: BrowserActions
    var avatarSize: CGFloat = 28
    /// The bar has no Back button (iPhone): the menu lists the pages before and after, and holds the page's scripts,
    /// whose count sits on this button.
    var standsForBack = false

    @State private var showsShare = false
    @State private var showsScripts = false
    private var showsHome: Bool { browser.showsForumsHome }
    private var pageURL: URL? { showsHome ? nil : browser.currentURL }
    private var topic: ForumTopic? { showsHome ? nil : browser.pageContext.topic }

    var body: some View {
        Menu {
            headerSection
            ControlGroup {
                Button(action: goBack) { Label("Back", systemImage: "chevron.backward") }
                    .disabled(!browser.canNavigateBack)
                Button(action: browser.goForward) { Label("Forward", systemImage: "chevron.forward") }
                    .disabled(!browser.canNavigateForward)
                if browser.isLoading, !showsHome {
                    Button(action: browser.stopLoading) { Label("Stop loading", systemImage: "xmark") }
                } else {
                    Button(action: browser.reload) { Label("Reload", systemImage: "arrow.clockwise") }
                        .disabled(pageURL == nil)
                }
                Button(action: actions.showForumsHome) { Label("Home", systemImage: "house") }
                    .accessibilityIdentifier("browserHome")
            }
            // Four icons in one row (the default size wraps Home to its own).
            .controlGroupStyle(.palette)
            .controlSize(.small)
            // A palette keeps the menu open after a tap (the page would
            // change behind it, e.g. Back from Home); these are commands.
            .menuActionDismissBehavior(.enabled)
            if app.router.usesDrawer, browser.currentURL != nil || app.homeHasChat {
                Button {
                    if browser.currentURL != nil { browser.hideForumsHome() }
                    actions.openAssistant()
                } label: {
                    Text("Chat", comment: "Browser menu row and the edge that follows the finger: the chat with the Agent")
                    if app.settings.browserBarPosition.resolved(isSplit: false) == .top {
                        Text("Or pull the gold ring down", comment: "Browser menu: below Chat, the quicker way, with the address bar at the top")
                    } else {
                        Text("Or pull the gold ring up", comment: "Browser menu: below Chat, the quicker way")
                    }
                    Image(systemName: "bubble.left")
                }
                .accessibilityIdentifier("forumMenuChat")
            }
            if standsForBack { historyAndScriptsSection }
            pageSection
            if pageURL != nil {
                PageTranslationMenuItems(
                    translation: browser.translation, readingLanguage: ReadingLanguage.resolved(app.settings.readingLanguage)
                )
            }
            if let pageURL {
                ReaderMenuItem(app: app, browser: browser, reader: browser.reader)
                if Bookmark.isSavable(pageURL) {
                    Button(action: app.addBookmarkOfCurrentPage) {
                        Label("Add Bookmark", systemImage: "bookmark")
                    }
                    .accessibilityIdentifier("forumMenuAddBookmark")
                }
                Button { showsShare = true } label: {
                    Label("Share", systemImage: "square.and.arrow.up")
                }
                .accessibilityIdentifier("forumMenuShare")
                Button(action: savePDF) {
                    Label {
                        Text("Save as PDF", comment: "Page menu row: makes a PDF file of the page and opens the share sheet")
                    } icon: {
                        Image(systemName: "doc.richtext")
                    }
                }
                .accessibilityIdentifier("forumMenuSavePDF")
                Button(action: browser.showFindNavigator) {
                    Label("Find on Page", systemImage: "doc.text.magnifyingglass")
                }
                .accessibilityIdentifier("forumMenuFind")
            }
            Section {
                Button(action: app.openBookmarks) {
                    Label("Bookmarks", systemImage: "book")
                }
                Button(action: app.openDownloads) {
                    Label("Downloads", systemImage: "arrow.down.circle")
                }
                Button { actions.openPanel(.history) } label: {
                    Label("History", systemImage: "clock.arrow.circlepath")
                }
                Button { actions.openPanel(.settings) } label: {
                    Label("Settings", systemImage: "gearshape")
                }
            }
        } label: {
            avatar
        }
        .menuOrder(.fixed)
        .sheet(isPresented: $showsShare) {
            if let pageURL {
                PageShareSheet(items: PageShareItems.make(url: pageURL, title: browser.pageTitle, webView: browser.existingWebView, printed: browser.shownWebView))
                    .presentationDetents([.medium, .large])
            }
        }
        .popover(isPresented: $showsScripts) {
            PageCapabilitiesView(
                app: app, pageURL: pageURL, isPresented: $showsScripts, onFixScript: { app.startScriptRepair($0) }
            )
            .presentationCompactAdaptation(.popover)
        }
        .pagePDFExport(app.pdfExport)
        .accessibilityLabel(Text("Page menu", comment: "Browser bar button opening the page and site menu"))
        .accessibilityValue(Text(verbatim: standsForBack ? app.toolbarScriptAccessibilityDescription ?? "" : ""))
        .accessibilityShowsLargeContentViewer {
            Label {
                Text("Page menu", comment: "Browser bar button opening the page and site menu")
            } icon: {
                Image(systemName: "ellipsis.circle")
            }
        }
        .accessibilityIdentifier("forumSwitcher")
    }

    private func savePDF() {
        guard let webView = browser.shownWebView else { return }
        let title = browser.pageTitle == ForumBrowserModel.defaultPageTitle ? nil : browser.pageTitle
        app.pdfExport.start(renderer: webView, title: title, host: pageURL?.host())
    }

    private var avatar: some View {
        Image(systemName: "ellipsis.circle")
            .font(.system(size: 18, weight: .medium))
            .foregroundStyle(DCTheme.ink)
            .frame(width: avatarSize, height: avatarSize)
            .accessibilityHidden(true)
        .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)
        .overlay(alignment: .topTrailing) {
            if standsForBack { ScriptCountBadge(summary: app.toolbarScriptBadgeSummary) }
        }
        .contentShape(Rectangle())
    }

    // MARK: Sections

    @ViewBuilder
    private var headerSection: some View {
        Section {
            // This site: the same row on every page.
            if let host = ForumMenuHeader.plainHost(pageURL) {
                Menu {
                    if let blocks = SiteBlocking(app: app, url: pageURL).isBlockingHere {
                        Toggle(isOn: blocks) {
                            Label("Block Ads on This Site", systemImage: "shield.lefthalf.filled")
                        }
                        .accessibilityIdentifier("menuToggleAdsOnSite")
                    }
                    AppLinkMenuItems(app: app, browser: browser, url: pageURL)
                    SiteViewMenuItems(app: app, browser: browser, url: pageURL)
                } label: {
                    Text(host)
                    Image(systemName: "globe")
                }
                .accessibilityIdentifier("forumMenuSite")
            }
        }
    }

    private var historyAndScriptsSection: some View {
        Section {
            let after = browser.pagesAfter, before = browser.pagesBefore
            if !(after.isEmpty && before.isEmpty) {
                Menu {
                    if !after.isEmpty {
                        Section("Forward") {
                            ForEach(after.reversed()) { historyRow($0, systemImage: "chevron.forward") }
                        }
                    }
                    if !before.isEmpty {
                        Section("Back") {
                            ForEach(before) { historyRow($0, systemImage: "chevron.backward") }
                        }
                    }
                } label: {
                    Label {
                        Text("Pages before and after", comment: "Page menu row: a submenu with the pages to go back or forward to")
                    } icon: {
                        Image(systemName: "list.bullet")
                    }
                }
                .accessibilityIdentifier("forumMenuPages")
            }
            if pageURL != nil {
                Button { showsScripts = true } label: {
                    Text("Scripts on this page")
                    if let count = app.toolbarScriptAccessibilityDescription { Text(verbatim: count) }
                    Image(systemName: "curlybraces")
                }
                .accessibilityIdentifier("forumMenuScripts")
            }
        }
    }

    private func historyRow(_ page: BrowserHistoryPage, systemImage: String) -> some View {
        Button { browser.open(page) } label: {
            Text(verbatim: page.title)
            Text(verbatim: page.address)
            Image(systemName: systemImage)
        }
    }

    @ViewBuilder
    private var pageSection: some View {
        Section {
            if let topic = app.currentTopic, self.topic != nil {
                Button(action: app.toggleWatchCurrentTopic) {
                    if app.isWatched(topicKey: topic.topicKey) {
                        Label("Unfollow discussion", systemImage: "eye.slash")
                    } else {
                        Label("Follow this discussion", systemImage: "eye")
                    }
                }
            }
            if self.topic != nil, browser.canTranslatePostsOnScreen {
                Button(action: actions.translatePosts) {
                    Label {
                        Text("Translate posts on screen", comment: "Page menu row on a forum thread: opens a sheet with the visible posts, each beside its original")
                    } icon: {
                        Image(systemName: "text.bubble")
                    }
                }
                .accessibilityIdentifier("menuTranslatePosts")
            }
        }
    }

    // MARK: Actions

    private func goBack() {
        browser.navigateBack()
    }
}


/// What the browser menu's site row shows: the page's host, on every page.
enum ForumMenuHeader {
    /// Nil also for a host the submenu's rows can't use, so the submenu is never empty.
    static func plainHost(_ url: URL?) -> String? {
        guard url?.host.flatMap(ContentBlockingRules.normalizedHost) != nil else { return nil }
        let host = BrowserAddress.host(url)
        return host.isEmpty ? nil : host
    }
}
