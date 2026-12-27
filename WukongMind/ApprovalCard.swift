import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

// MARK: - When the card comes up

/// Brings the card of a waiting request up over the page (docs/wukongmind/design-unified.md, "The card over the page"),
/// only for the cards of `AgentConfirmation.risesOverPage`. It answers nothing: pushing the card down leaves the request where it is.
///
/// It waits while a finger is on the page and for `quiet` after it lifts, and while the person types. A request whose
/// card was on screen does not come up by itself again.
@MainActor
final class ApprovalCardRise {
    enum Drawer: Equatable { case closed, card, conversation, leaving }

    struct Scene: Equatable {
        /// The requests of the tab in front, oldest first; empty when the oldest is not a rising card.
        var waiting: [UUID] = []
        /// A page is in front, in the drawer layout, with nothing over it.
        var isPageInFront = false
        var isTyping = false
        var drawer = Drawer.closed
    }

    static let quiet = Duration.seconds(1)

    /// The clock and how a wait passes; tests replace both.
    var now: () -> ContinuousClock.Instant = { .now }
    var sleep: @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) }

    private let raise: () -> Void
    private let lower: () -> Void
    /// The card of this request left the screen without an answer.
    private let pushedDown: (UUID) -> Void
    private var scene = Scene()
    /// Requests whose card was on screen.
    private var seen: Set<UUID> = []
    /// Those of the tab in front while the card is up.
    private var onScreen: Set<UUID> = []
    private var isTouched = false
    private var liftedAt: ContinuousClock.Instant?
    private var wait: Task<Void, Never>?
    private weak var coveredBar: BrowserBarScrollCoordinator?

    init(raise: @escaping () -> Void, lower: @escaping () -> Void, pushedDown: @escaping (UUID) -> Void) {
        self.raise = raise
        self.lower = lower
        self.pushedDown = pushedDown
    }

    /// A finger came down on the page in front, or the last one lifted.
    func pageTouched(_ down: Bool) {
        if isTouched, !down { liftedAt = now() }
        isTouched = down
        riseIfDue()
    }

    func update(_ scene: Scene) {
        self.scene = scene
        let waiting = Set(scene.waiting)
        switch scene.drawer {
        case .card:
            // Another tab came to the front under the card: its own requests were neither answered nor pushed down.
            seen.subtract(onScreen.subtracting(waiting))
            onScreen = waiting
            seen.formUnion(waiting)
            if waiting.isEmpty { lower() }
        case .conversation:
            onScreen = []
            seen.formUnion(waiting)
        case .closed, .leaving:
            if !scene.isPageInFront {
                // Taken away by a wider window (the panel shows it now), Home or the tabs, not by the person: it comes back.
                seen.subtract(onScreen)
            } else if let first = scene.waiting.first, onScreen.contains(first) {
                pushedDown(first)
            }
            onScreen = []
        }
        riseIfDue()
    }

    private func riseIfDue() {
        wait?.cancel()
        wait = nil
        guard scene.drawer == .closed, scene.isPageInFront, !scene.isTyping, !isTouched,
              scene.waiting.contains(where: { !seen.contains($0) }) else { return }
        if let liftedAt {
            let left = liftedAt + Self.quiet - now()
            if left > .zero {
                wait = Task { [weak self, sleep] in
                    guard (try? await sleep(left)) != nil, !Task.isCancelled else { return }
                    self?.riseIfDue()
                }
                return
            }
        }
        raise()
    }

    /// The card covers `height` of the page: the page can be scrolled that much further, and does not move by itself.
    func cover(_ bar: BrowserBarScrollCoordinator, by height: CGFloat) {
        if coveredBar !== bar { coveredBar?.coveredBottom = 0 }
        coveredBar = bar
        bar.coveredBottom = height
    }

    func uncover() {
        coveredBar?.coveredBottom = 0
        coveredBar = nil
    }
}

/// Tells when a finger is down on the page. It never recognizes anything, so it takes nothing from the page's gestures.
final class PageTouchRecognizer: UIGestureRecognizer {
    private let onChange: (Bool) -> Void
    private var down: Set<UITouch> = []

    init(onChange: @escaping (Bool) -> Void) {
        self.onChange = onChange
        super.init(target: nil, action: nil)
        cancelsTouchesInView = false
        delaysTouchesEnded = false
    }

    override func canPrevent(_ other: UIGestureRecognizer) -> Bool { false }
    override func canBePrevented(by other: UIGestureRecognizer) -> Bool { false }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        if down.isEmpty { onChange(true) }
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
        onChange(false)
        if state == .possible { state = .failed }
    }
}

extension AppModel {
    func approvalCardScene(isTyping: Bool) -> ApprovalCardRise.Scene {
        let gate = agentConfirmations
        return .init(
            waiting: gate.current?.risesOverPage == true ? gate.pending.map(\.id) : [],
            isPageInFront: isDrawerAvailable && rootPresentation == nil,
            isTyping: isTyping,
            drawer: router.wantsDrawer ? (router.drawerDetent == .card ? .card : .conversation)
                : router.drawerPhase == .closed ? .closed : .leaving
        )
    }

    /// The drawer at the card's height, measured before it comes up so that it does not change its height on the way.
    func raiseApprovalCard() {
        guard let card = agentConfirmations.current else { return }
        if let window = AIDrawerContent.window() {
            router.cardHeight = ApprovalCardDrawer.height(of: card, gate: agentConfirmations, in: window)
        }
        router.openDrawer(at: .card)
    }
}

/// Reads what `ApprovalCardRise` needs, so that only this empty view renders again for it.
struct ApprovalCardWatcher: View {
    let app: AppModel
    @ObservedObject var tabs: BrowserTabs
    @ObservedObject var router: PresentationRouter

    var body: some View {
        PerTab(app: app, router: router, browser: tabs.currentTab.browser)
    }

    private struct PerTab: View {
        @ObservedObject var app: AppModel
        @ObservedObject var router: PresentationRouter
        @ObservedObject var browser: ForumBrowserModel

        var body: some View {
            let scene = app.approvalCardScene(isTyping: browser.isSystemKeyboardVisible || browser.isEditingAddress)
            Color.clear
                .frame(width: 0, height: 0)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                .onChange(of: scene, initial: true) { app.approvalCards.update(scene) }
            if scene.drawer == .card {
                // The window turned or got another size: the card's room did too.
                Color.clear
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .onGeometryChange(for: CGSize.self) { $0.size } action: { router.cardWindow = $0 }
            }
        }
    }
}

// MARK: - The card in the drawer

/// The drawer at its `.card` height: the one card, nothing of the conversation.
///
/// The height goes one way: the card is laid out in a scroll view, so its height depends on the width alone and not on
/// the drawer's height that is made from it. A card higher than `share` of the window scrolls.
struct ApprovalCardDrawer: View {
    let app: AppModel
    @ObservedObject var tabs: BrowserTabs
    @ObservedObject var router: PresentationRouter
    /// Stays while the drawer closes over an answered request.
    @State private var last: AgentConfirmation?
    /// The drawer has stopped moving.
    @State private var hasRisen = false
    @State private var contentHeight: CGFloat = 0

    /// How much of the window the card may take. A Your step is done on the page above it.
    static func share(of card: AgentConfirmation) -> CGFloat { card.kind != nil ? 0.5 : 0.8 }

    var body: some View {
        let gate = tabs.currentTab.confirmations
        let waiting = gate.current.flatMap { $0.risesOverPage ? $0 : nil }
        ScrollView {
            if let card = waiting ?? last {
                Self.content(card, gate: gate)
                    .id(card.id)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
            }
        }
        .scrollBounceBehavior(.basedOnSize)
        // Low windows and large text: shows that there is more below.
        .scrollIndicatorsFlash(trigger: Shown(card: waiting?.id, hasRisen: hasRisen))
        .background { DidAppear { hasRisen = true } }
        .onChange(of: waiting, initial: true) { if let waiting { last = waiting } }
        .onChange(of: Shown(card: waiting?.id, hasRisen: hasRisen), initial: true) { _, shown in
            guard shown.hasRisen, let waiting else { return }
            gate.cardShown(waiting.id)
            coverPage()
            if waiting.kind != nil { revealField() }
        }
        .onChange(of: Room(content: contentHeight, card: waiting?.id, window: router.cardWindow)) { fit() }
        .onDisappear { app.approvalCards.uncover() }
        // VoiceOver's escape (two-finger scrub) puts the card down, unanswered.
        .accessibilityElement(children: .contain)
        .accessibilityAction(.escape) { router.closeDrawer() }
    }

    private struct Shown: Equatable { let card: UUID?; let hasRisen: Bool }
    private struct Room: Equatable { let content: CGFloat; let card: UUID?; let window: CGSize }

    private static func content(_ card: AgentConfirmation, gate: AgentConfirmationGate) -> some View {
        AgentRequestCard(confirmation: card, gate: gate)
            .padding(.top, DCTheme.space6)
            .padding(.horizontal, DCTheme.spacingL)
            .padding(.bottom, DCTheme.spacingS)
    }

    /// The card's height before it is on screen.
    static func height(of card: AgentConfirmation, gate: AgentConfirmationGate, in window: UIWindow) -> CGFloat {
        let size = DynamicTypeSize(window.traitCollection.preferredContentSizeCategory) ?? .large
        let host = UIHostingController(rootView: content(card, gate: gate).environment(\.dynamicTypeSize, size))
        host.safeAreaRegions = []
        let fitting = host.sizeThatFits(in: CGSize(width: window.bounds.width, height: .greatestFiniteMagnitude))
        return room(for: fitting.height, card: card, windowHeight: window.bounds.height, safeBottom: window.safeAreaInsets.bottom)
    }

    /// The detent for a card of `content` height; the system adds the safe area under it.
    static func room(for content: CGFloat, card: AgentConfirmation, windowHeight: CGFloat, safeBottom: CGFloat) -> CGFloat {
        min(content.rounded(.up), (windowHeight * share(of: card) - safeBottom).rounded(.down))
    }

    private func fit() {
        guard contentHeight > 0, let card = last, let window = AIDrawerContent.window() else { return }
        let height = Self.room(for: contentHeight, card: card, windowHeight: window.bounds.height, safeBottom: window.safeAreaInsets.bottom)
        if abs(height - router.cardHeight) > 1 { router.cardHeight = height }
        coverPage()
    }

    private var covered: CGFloat { router.cardHeight + (AIDrawerContent.window()?.safeAreaInsets.bottom ?? 0) }

    private func coverPage() {
        guard hasRisen else { return }
        app.approvalCards.cover(app.browser.barMorph, by: covered)
    }

    private func revealField() {
        guard let height = AIDrawerContent.window()?.bounds.height, height > 0 else { return }
        let bridge = app.browser.agentBridge, visible = 1 - covered / height
        Task { await bridge.revealPrivateField(visibleShare: visible) }
    }
}

/// Runs once the presentation this view is in has finished moving.
private struct DidAppear: UIViewControllerRepresentable {
    let action: () -> Void

    func makeUIViewController(context: Context) -> Controller { Controller(action: action) }
    func updateUIViewController(_ controller: Controller, context: Context) {}

    final class Controller: UIViewController {
        private let action: () -> Void
        init(action: @escaping () -> Void) {
            self.action = action
            super.init(nibName: nil, bundle: nil)
        }
        @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not used") }
        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            action()
        }
    }
}
