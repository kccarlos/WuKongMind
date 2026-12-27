import SwiftUI
import UIKit.UIGestureRecognizerSubclass

// Voice around the address bar: the gold band and the light behind the bar, the slide that mutes or ends, and the
// words above. They lie over or under the bar, get its size on every frame and never give one back, so the bar
// morphs as it does without voice. The rules are in Voice/VoiceBand.swift.

extension AppModel {
    /// What the band shows now.
    func voiceBandState(_ session: VoiceSession.State?) -> VoiceBandState {
        var step = 0
        if case .running(let current, _) = browserAgent.runState { step = current }
        return .resolve(session: session, agent: agentRingState(isAvailable: true), step: step, isHolding: isHoldingAnswer)
    }
}

extension VoiceBandState.Tint {
    var color: Color {
        switch self {
        case .gold: DCTheme.gold
        case .blue: Color(light: 0x2F6FE0, dark: 0x5B9BFF)
        case .red: DCTheme.cinnabar
        case .grey: DCTheme.borderStrong
        }
    }
}

// MARK: - Light

/// The light in the bar's background: gold listens, blue works, red waits for the person, grey is muted. The word
/// above the bar says the same.
struct VoiceBarLight: View {
    @ObservedObject var app: AppModel
    @ObservedObject var live: VoiceLiveState
    let pulse: VoicePulse
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let tint = app.voiceBandState(live.session).tint(muted: live.isMuted)
        Capsule()
            .fill(
                EllipticalGradient(
                    colors: [(tint?.color ?? .clear).opacity(0.34), .clear],
                    center: .bottom, startRadiusFraction: 0, endRadiusFraction: 0.75
                )
            )
            .opacity(tint == nil ? 0 : 1)
            .animation(DCMotion.respecting(reduceMotion, DCMotion.standard), value: tint)
            .modifier(VoiceGlow(pulse: pulse))
    }
}

/// Brighter and dimmer with the breath and the voices.
private struct VoiceGlow: ViewModifier {
    let pulse: VoicePulse

    func body(content: Content) -> some View {
        content.opacity(0.6 + 0.4 * pulse.look.brightness)
    }
}

// MARK: - Band

/// Over the bar, the bar's own size: the band, the slide, and the finger that slides.
struct VoiceBandLayer: View {
    @ObservedObject var app: AppModel
    @ObservedObject var voice: VoiceController
    @ObservedObject var live: VoiceLiveState
    let isPill: Bool
    let isSplit: Bool
    let isTop: Bool
    let leadingButtons: Int
    let trailingButtons: Int
    /// Nil where there is no chat to pull out (the split layout, Home without a page).
    let openChat: (() -> Void)?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let state = app.voiceBandState(live.session)
        ZStack {
            VoiceBand(state: state, isMuted: live.isMuted, startedAt: live.startedAt, hasRing: !isPill && !isSplit, pulse: voice.mood.pulse)
            if state.isOn {
                if let slide = live.slide, slide.direction != nil {
                    VoiceSlideFace(slide: slide, isMuted: live.isMuted, holdsBack: live.slideHoldsBack, isPill: isPill, isTop: isTop)
                }
                VoiceSlideCatcher(
                    voice: voice, ringPull: app.ringPull, isPill: isPill, isTop: isTop, openChat: openChat, reduceMotion: reduceMotion,
                    leadingButtons: leadingButtons, trailingButtons: trailingButtons,
                    maxFieldWidth: isSplit ? BrowserBarMorphMetrics.maxBarWidth : .infinity
                )
            }
        }
        .allowsHitTesting(false)
        .onChange(of: isWorking(state), initial: true) { _, works in voice.mood.agentWorks = works }
    }

    private func isWorking(_ state: VoiceBandState) -> Bool {
        if case .working = state { true } else { false }
    }
}

/// The line itself: grows out of the ring, turns while something is under way, and goes back the same way.
private struct VoiceBand: View {
    let state: VoiceBandState
    let isMuted: Bool
    let startedAt: Date
    /// The ring's place is on screen: the band grows out of it. Elsewhere it fades in and out.
    let hasRing: Bool
    let pulse: VoicePulse

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// 0: the ring's circle. 1: around the bar.
    @State private var extent: CGFloat = 0
    @State private var isShown = false
    @State private var isStretched = false
    @State private var isLit = false
    @State private var lineWidth = VoiceBandMotion.lineWidth

    private var isConnected: Bool {
        switch state {
        case .off, .connecting: false
        default: true
        }
    }

    private var turns: Bool {
        switch state {
        case .connecting, .reconnecting, .working: !reduceMotion
        default: false
        }
    }

    private var color: Color { isMuted ? DCTheme.borderStrong : DCTheme.gold }

    var body: some View {
        ZStack {
            if isShown {
                TimelineView(.animation(paused: !turns)) { timeline in
                    line(at: timeline.date)
                }
                .transition(.opacity)
            }
        }
        #if DEBUG
        .overlay {
            // UI tests read where the band is.
            if isShown, AssistantDebug.has("-dc-browse-debug") {
                Color.clear
                    .accessibilityElement()
                    .accessibilityLabel(Text(verbatim: "\(state) \(isMuted ? "muted" : "on")"))
                    .accessibilityIdentifier("voiceBand")
            }
        }
        #endif
        .onAppear { if state.isOn { show(animated: false) } }
        .onChange(of: state.isOn) { _, isOn in isOn ? show(animated: true) : hide() }
        .onChange(of: isConnected) { _, _ in light() }
    }

    private func line(at now: Date) -> some View {
        let connectingFor = now.timeIntervalSince(startedAt)
        let part = VoiceBandMotion.brightPart(state, connectingFor: connectingFor, reduceMotion: reduceMotion)
        var from: CGFloat = 0
        if let turn = VoiceBandMotion.turn(state, connectingFor: connectingFor, reduceMotion: reduceMotion) {
            let passed = state == .connecting ? connectingFor - VoiceBandMotion.turnsAfter : now.timeIntervalSinceReferenceDate
            from = CGFloat((passed / turn).truncatingRemainder(dividingBy: 1))
        }
        return ZStack {
            VoiceBandLine(extent: extent, from: 0, part: 1)
                .stroke(color.opacity(0.28), style: StrokeStyle(lineWidth: VoiceBandMotion.lineWidth))
            VoiceBandInk(
                line: VoiceBandLine(extent: extent, from: from, part: part), color: color,
                extraWidth: lineWidth - VoiceBandMotion.lineWidth, pulse: pulse
            )
        }
    }

    private func show(animated: Bool) {
        isLit = false
        lineWidth = VoiceBandMotion.lineWidth
        guard animated, !reduceMotion else {
            extent = 1
            isShown = true
            isStretched = true
            isLit = isConnected
            return
        }
        isStretched = false
        guard hasRing else {
            extent = 1
            withAnimation(DCMotion.respecting(reduceMotion, DCMotion.standard)) { isShown = true } completion: { stretched() }
            return
        }
        extent = 0
        isShown = true
        // After the ring's circle has been drawn once.
        DispatchQueue.main.async {
            withAnimation(DCMotion.respecting(reduceMotion, DCMotion.voiceBandOut)) { extent = 1 } completion: { stretched() }
        }
    }

    private func stretched() {
        guard state.isOn else { return }
        isStretched = true
        light()
    }

    /// Around the bar and connected: bright at once, then down to the usual line.
    private func light() {
        guard isStretched, isConnected, !isLit else { return }
        isLit = true
        guard !reduceMotion else { return }
        lineWidth = VoiceBandMotion.litWidth
        DispatchQueue.main.async {
            withAnimation(DCMotion.respecting(reduceMotion, DCMotion.voiceFade)) { lineWidth = VoiceBandMotion.lineWidth }
        }
    }

    private func hide() {
        guard isShown else { return }
        isStretched = false
        guard !reduceMotion else {
            isShown = false
            extent = 0
            return
        }
        withAnimation(DCMotion.respecting(reduceMotion, DCMotion.voiceBandBack)) {
            extent = 0
            // In the pill there is no ring to become: it goes out on the way.
            if !hasRing { isShown = false }
        } completion: {
            if !state.isOn { isShown = false }
        }
    }
}

/// The bright part of the line: its width follows the voices, its glow breathes.
struct VoiceBandInk: View {
    let line: VoiceBandLine
    let color: Color
    /// While it lights up.
    var extraWidth: CGFloat
    let pulse: VoicePulse

    var body: some View {
        let _ = PerfProbe.hit("VoiceBandInk.body")
        let look = pulse.look
        let cap: CGLineCap = line.part < 1 ? .round : .butt
        line.stroke(color.opacity(0.4 * look.brightness), style: StrokeStyle(lineWidth: look.lineWidth + extraWidth + 6, lineCap: cap))
        line.stroke(color.opacity(0.5 + 0.5 * look.brightness), style: StrokeStyle(lineWidth: look.lineWidth + extraWidth, lineCap: cap))
    }
}

/// A part of the band's capsule, from the middle of its trailing end and around; `from` and `part` in turns.
struct VoiceBandLine: Shape {
    var extent: CGFloat
    var from: CGFloat
    var part: CGFloat

    var animatableData: CGFloat {
        get { extent }
        set { extent = newValue }
    }

    func path(in rect: CGRect) -> Path {
        let frame = VoiceBandShape.frame(bar: rect.size, progress: extent).offsetBy(dx: rect.minX, dy: rect.minY)
        let radius = min(frame.width, frame.height) / 2
        var whole = Path()
        whole.move(to: CGPoint(x: frame.maxX, y: frame.midY))
        whole.addArc(center: CGPoint(x: frame.maxX - radius, y: frame.midY), radius: radius, startAngle: .degrees(0), endAngle: .degrees(90), clockwise: false)
        whole.addArc(center: CGPoint(x: frame.minX + radius, y: frame.midY), radius: radius, startAngle: .degrees(90), endAngle: .degrees(270), clockwise: false)
        whole.addArc(center: CGPoint(x: frame.maxX - radius, y: frame.midY), radius: radius, startAngle: .degrees(270), endAngle: .degrees(360), clockwise: false)
        whole.closeSubpath()
        guard part < 1 else { return whole }
        let end = from + part
        var path = whole.trimmedPath(from: from, to: min(1, end))
        if end > 1 { path.addPath(whole.trimmedPath(from: 0, to: end - 1)) }
        return path
    }
}

// MARK: - Slide

/// What the slide looks like: a cover over the bar, colour from the side it started, a knob under the finger, and
/// what letting go does. Left and right don't swap in a right-to-left language.
private struct VoiceSlideFace: View {
    let slide: VoiceSlide
    let isMuted: Bool
    let holdsBack: Bool
    let isPill: Bool
    let isTop: Bool

    private var isRight: Bool { slide.direction == .right }
    private var tint: Color { isRight ? DCTheme.inkMuted : DCTheme.cinnabar }

    private var words: Text {
        switch (isRight, isMuted, slide.isAtEnd) {
        case (true, false, false): Text("Slide to the end to mute", comment: "On the address bar while the finger slides right during voice")
        case (true, false, true): Text("Release to mute", comment: "On the address bar: the finger has slid far enough")
        case (true, true, false): Text("Slide to the end to unmute", comment: "On the address bar while the finger slides right during voice")
        case (true, true, true): Text("Release to unmute", comment: "On the address bar: the finger has slid far enough")
        case (false, _, false) where holdsBack: Text("Slide to the end to hold back", comment: "On the address bar while the finger slides left in the five seconds before a send or a delete")
        case (false, _, true) where holdsBack: Text("Release to hold back", comment: "On the address bar: the finger has slid far enough")
        case (false, _, false): Text("Slide to the end to end voice", comment: "On the address bar while the finger slides left during voice")
        case (false, _, true): Text("Release to end voice", comment: "On the address bar: the finger has slid far enough")
        }
    }

    private var symbol: String {
        isRight ? (isMuted ? "mic.fill" : "mic.slash.fill") : holdsBack ? "hand.raised.fill" : "phone.down.fill"
    }

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            let knob = max(0, size.height - 8)
            let way = slide.fraction * max(0, size.width - size.height)
            ZStack(alignment: isRight ? .leading : .trailing) {
                Capsule().fill(DCTheme.surface)
                Capsule()
                    .fill(tint.opacity(slide.isAtEnd ? 0.34 : 0.2))
                    .frame(width: way + size.height)
                if !isPill {
                    label
                        .padding(.leading, isRight ? 12 : size.height)
                        .padding(.trailing, isRight ? size.height : 12)
                        .frame(maxWidth: .infinity)
                }
                Image(systemName: symbol)
                    .font(.system(size: knob * 0.42, weight: .semibold))
                    .foregroundStyle(DCTheme.surface)
                    .frame(width: knob, height: knob)
                    .background(tint, in: Circle())
                    .offset(x: isRight ? 4 + way : -4 - way)
            }
            .clipShape(Capsule())
            .overlay(alignment: isTop ? .bottom : .top) {
                // The pill is too short for the words.
                if isPill {
                    label
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(DCTheme.surface, in: Capsule())
                        .overlay { Capsule().stroke(DCTheme.border) }
                        .fixedSize()
                        .offset(y: isTop ? 40 : -40)
                }
            }
            .opacity(min(1, slide.distance / 35))
        }
        .environment(\.layoutDirection, .leftToRight)
        .accessibilityHidden(true)
    }

    private var label: some View {
        words
            .font(.footnote.weight(.semibold))
            .foregroundStyle(isRight ? DCTheme.ink : DCTheme.cinnabar)
            .lineLimit(1)
            .minimumScaleFactor(0.6)
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }
}

/// Watches the finger on the bar without taking its place in the layout: the recognizer hangs on the window, so a tap still reaches the bar, and a slide takes the touch away from it.
struct VoiceSlideCatcher: UIViewRepresentable {
    let voice: VoiceController
    let ringPull: RingPullModel
    let isPill: Bool
    let isTop: Bool
    let openChat: (() -> Void)?
    let reduceMotion: Bool
    let leadingButtons: Int
    let trailingButtons: Int
    let maxFieldWidth: CGFloat

    func makeUIView(context: Context) -> CatcherView { Self.view(for: voice) }

    static func view(for voice: VoiceController) -> CatcherView {
        let view = CatcherView()
        view.isUserInteractionEnabled = false
        view.recognizer.changed = { [weak voice] slide in
            guard let voice else { return }
            if slide.isAtEnd, voice.live.slide?.isAtEnd != true { DCHaptics.tap() }
            voice.slid(slide)
        }
        view.recognizer.finished = { [weak voice] in voice?.finishSlide() }
        view.recognizer.cancelled = { [weak voice] in voice?.live.slide = nil }
        return view
    }

    func updateUIView(_ view: CatcherView, context: Context) {
        view.startRange = { width in
            VoiceSlide.startRange(
                barWidth: width, isPill: isPill,
                leadingButtons: leadingButtons, trailingButtons: trailingButtons, maxFieldWidth: maxFieldWidth
            )
        }
        let recognizer = view.recognizer, isTop = isTop, openChat = openChat, reduceMotion = reduceMotion
        recognizer.makePull = { RingPull(startToBottomEdge: $0, pullsDown: isTop, chatAvailable: openChat != nil) }
        recognizer.pulled = { [weak ringPull] in ringPull?.show($0, reduceMotion: reduceMotion) }
        recognizer.openChat = openChat ?? {}
        view.reach = isPill ? max(0, (BrowserBarMorphMetrics.minHitTargetHeight - view.bounds.height) / 2) : 0
    }

    final class CatcherView: UIView, UIGestureRecognizerDelegate {
        let recognizer = VoiceSlideRecognizer()
        var startRange: (CGFloat) -> ClosedRange<CGFloat> = { 0...$0 }
        /// The pill can be touched a little above and below itself.
        var reach: CGFloat = 0

        /// The bar goes, as when an iPad window grows into the split layout: so does the slide.
        override func willMove(toWindow newWindow: UIWindow?) {
            super.willMove(toWindow: newWindow)
            recognizer.stop()
        }

        /// The window turned or got another size under the finger.
        override func layoutSubviews() {
            super.layoutSubviews()
            recognizer.stopIfWindowChanged()
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            recognizer.view?.removeGestureRecognizer(recognizer)
            guard window != nil else { return }
            recognizer.delegate = self
            window?.addGestureRecognizer(recognizer)
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            // A sheet over the bar has its own touches.
            var top = window?.rootViewController?.presentedViewController
            while let next = top?.presentedViewController { top = next }
            if let sheet = top?.viewIfLoaded, touch.view?.isDescendant(of: sheet) == true { return false }
            return startsSlide(at: touch.location(in: self))
        }

        func startsSlide(at point: CGPoint) -> Bool {
            guard bounds.insetBy(dx: 0, dy: -reach).contains(point) else { return false }
            let isMirrored = effectiveUserInterfaceLayoutDirection == .rightToLeft
            return startRange(bounds.width).contains(isMirrored ? bounds.width - point.x : point.x)
        }
    }
}

/// How the window lies. While it is the same, a finger's places in it can be compared; a half turn keeps the size but
/// sends a still finger to the other side.
struct WindowPose: Equatable {
    var size = CGSize.zero
    var orientation = UIInterfaceOrientation.unknown

    /// Of the window a view is in; the view may be the window, whose own `window` is nil.
    init(of view: UIView?) {
        guard let window = view as? UIWindow ?? view?.window else { return }
        size = window.bounds.size
        orientation = window.windowScene?.effectiveGeometry.interfaceOrientation ?? .unknown
    }
}

/// One finger's way, in `VoiceSlide`'s terms. Up or down it is a `RingPull`, which opens the chat; voice goes on.
final class VoiceSlideRecognizer: UIGestureRecognizer {
    var changed: @MainActor (VoiceSlide) -> Void = { _ in }
    var finished: @MainActor () -> Void = {}
    var cancelled: @MainActor () -> Void = {}
    var makePull: @MainActor (_ startToBottomEdge: CGFloat) -> RingPull = { RingPull(startToBottomEdge: $0, pullsDown: false) }
    var pulled: @MainActor (RingPull?) -> Void = { _ in }
    var openChat: @MainActor () -> Void = {}
    private var slide = VoiceSlide()
    private var finger: UITouch?
    private var way: RingFinger?
    private var start = CGPoint.zero
    private var windowPose: WindowPose?

    /// Ends the slide without doing what it says; the finger counts again when it next lands.
    func stop() {
        guard finger != nil else { return }
        if state == .began || state == .changed {
            cancelled()
            pulled(nil)
        }
        isEnabled = false
        isEnabled = true
    }

    func stopIfWindowChanged() {
        if finger != nil, WindowPose(of: view) != windowPose { stop() }
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        guard finger == nil, let touch = touches.first else {
            touches.forEach { ignore($0, for: event) }
            return
        }
        finger = touch
        start = touch.location(in: nil)
        let pose = WindowPose(of: view)
        windowPose = pose
        slide = VoiceSlide()
        way = RingFinger(at: start, time: touch.timestamp, pose: pose, pull: makePull(pose.size.height - start.y))
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        stopIfWindowChanged()
        guard let finger, touches.contains(finger) else { return }
        let point = finger.location(in: nil)
        slide.moved(x: point.x - start.x, y: point.y - start.y)
        let reached = way?.move(to: point, time: finger.timestamp, pose: WindowPose(of: view)) ?? false
        switch slide.phase {
        case .undecided: return
        case .vertical:
            switch way?.pull.phase {
            case .still: return
            case .pulling:
                take(finger)
                if reached { DCHaptics.tap() }
                pulled(way?.pull)
            default: state = .failed
            }
        case .sliding:
            take(finger)
            changed(slide)
        }
    }

    private func take(_ finger: UITouch) {
        guard state == .possible else {
            state = .changed
            return
        }
        state = .began
        // SwiftUI's button holds the touch since it landed, and lifting inside it would tap: let go of it.
        for other in finger.gestureRecognizers ?? [] where other !== self {
            other.isEnabled = false
            other.isEnabled = true
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        stopIfWindowChanged()
        guard state == .began || state == .changed else {
            state = .failed
            return
        }
        // Read first: `.ended` resets the finger at once.
        let isPull = slide.phase == .vertical
        let outcome = finger.flatMap { way?.lift(at: $0.location(in: nil), time: $0.timestamp, pose: WindowPose(of: view)) }
        state = .ended
        guard isPull else { return finished() }
        pulled(nil)
        if outcome == .openChat { openChat() }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        if state == .began || state == .changed {
            cancelled()
            pulled(nil)
        }
        state = .cancelled
    }

    /// The name's button takes the touch the moment it lands; the slide may still come.
    override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }

    override func reset() {
        super.reset()
        finger = nil
        way = nil
        slide = VoiceSlide()
    }
}

// MARK: - Buttons and VoiceOver

/// The slides for VoiceOver, on the ring's place and on the pill.
struct VoiceBarActions: View {
    @ObservedObject var voice: VoiceController
    var openChat: (() -> Void)?

    var body: some View {
        if voice.isActive {
            if let openChat {
                Button("Open chat", action: openChat)
            }
            if voice.isHoldingAnswer {
                Button("Hold back") { voice.holdBackAnswer() }
            }
            Button(voice.session?.isMuted == true ? "Unmute" : "Mute") { voice.toggleMute() }
            Button("End voice") { voice.end() }
        }
    }
}

/// Beside Cancel while the address is edited: the lit ring says that voice goes on, and mutes it.
struct VoiceEditButton: View {
    @ObservedObject var voice: VoiceController
    @ObservedObject var live: VoiceLiveState

    var body: some View {
        if voice.isActive {
            Button {
                DCHaptics.tap()
                voice.toggleMute()
            } label: {
                Image(systemName: live.isMuted ? "mic.slash.fill" : "mic.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(live.isMuted ? DCTheme.inkMuted : DCTheme.goldInk)
                    .frame(width: 32, height: 32)
                    .overlay {
                        Circle().stroke(live.isMuted ? DCTheme.borderStrong : DCTheme.gold, lineWidth: VoiceBandMotion.lineWidth)
                    }
                    .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(live.isMuted ? Text("Unmute") : Text("Mute"))
            .accessibilityIdentifier("addressVoice")
        }
    }
}

// MARK: - Words

/// Above the bar: the caption, and one line with the state, the Agent's step, or why voice didn't start.
struct VoiceWords: View {
    @ObservedObject var app: AppModel
    @ObservedObject var voice: VoiceController
    @ObservedObject var live: VoiceLiveState

    var body: some View {
        VStack(spacing: DCTheme.spacingXS) {
            if voice.isActive, let session = voice.session {
                VoiceSessionWords(
                    session: session, engine: voice.audioEngine,
                    state: app.voiceBandState(live.session), perform: perform
                )
                #if DEBUG
                if VoiceDebug.showsTextInput { VoiceDebugField(voice: voice, session: session) }
                #endif
            } else if let notice = voice.notice {
                VoiceLineView(line: canType || notice.action != .typeInstead ? notice : notice.withoutAction, perform: perform)
            }
        }
        .modifier(WukongsWords(app: app, voice: voice))
        .frame(maxWidth: .infinity)
        // The slide says what it does; nothing else speaks meanwhile.
        .opacity(live.slide?.direction == nil ? 1 : 0)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("voiceWords")
        .onGeometryChange(for: CGFloat?.self) {
            $0.size.height > 1 ? $0.frame(in: .global).minY : nil
        } action: { voice.wordsPlace.top = $0 }
        .onDisappear { voice.wordsPlace.top = nil }
    }

    /// Home has no chat to type in.
    private var canType: Bool { !app.browser.showsForumsHome }

    private func perform(_ action: VoiceLine.Action) {
        DCHaptics.tap()
        switch action {
        case .openChat: app.showAIView()
        case .unmute: voice.toggleMute()
        case .resumeAudio: voice.audioEngine?.resume()
        case .goOn: voice.start()
        case .typeInstead:
            app.showAIView()
            voice.dismiss()
        case .openSettings:
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        case .changeLimit:
            voice.dismiss()
            app.requestedSettingsPage = .voice
        }
    }
}

private struct VoiceSessionWords: View {
    @ObservedObject var session: VoiceSession
    let engine: VoiceAudioEngine?
    let state: VoiceBandState
    let perform: (VoiceLine.Action) -> Void

    @State private var showsCaption = true

    var body: some View {
        let caption = caption
        VStack(spacing: DCTheme.spacingXS) {
            if let engine { VoiceEngineWords(engine: engine, perform: perform) }
            if showsCaption, !caption.isEmpty { VoiceCaption(text: caption) }
            if let line = state.line(muted: session.isMuted), !line.givesWayToCaption || !showsCaption || caption.isEmpty {
                VoiceLineView(line: line, detail: minutesLeft, perform: perform)
            } else if let minutesLeft {
                VoiceLineView(line: VoiceLine(text: minutesLeft), perform: perform)
            }
        }
        .task(id: CaptionKey(text: caption, isSpeaking: session.state == .speaking)) {
            showsCaption = true
            guard session.state != .speaking else { return }
            try? await Task.sleep(for: .seconds(VoiceBandMotion.captionStay))
            guard !Task.isCancelled else { return }
            withDCAnimation(DCMotion.voiceFade) { showsCaption = false }
        }
    }

    private struct CaptionKey: Hashable {
        let text: String
        let isSpeaking: Bool
    }

    private var minutesLeft: String? {
        session.minutesLeft.map { String(localized: "\($0) min left", comment: "Above the bar during voice: the minutes left of the time limit") }
    }

    /// The model's line once it answers, else the person's.
    private var caption: String {
        let model = session.lastModelText.trimmingCharacters(in: .whitespacesAndNewlines)
        let user = session.lastUserText.trimmingCharacters(in: .whitespacesAndNewlines)
        switch session.state {
        case .speaking: return model
        case .listening, .thinking: return user.isEmpty ? model : user
        default: return ""
        }
    }
}

/// A call or Siri took the audio, or the microphone gives nothing.
private struct VoiceEngineWords: View {
    @ObservedObject var engine: VoiceAudioEngine
    let perform: (VoiceLine.Action) -> Void

    var body: some View {
        if engine.needsResume {
            VoiceLineView(
                line: VoiceLine(
                    text: engine.notice ?? String(localized: "Tap to resume"),
                    symbol: "play.circle.fill", action: .resumeAudio
                ),
                perform: perform
            )
            .accessibilityIdentifier("voiceResume")
        } else if let notice = engine.notice {
            VoiceLineView(line: VoiceLine(text: notice), perform: perform)
        } else if engine.health.noMicrophoneSignal {
            VoiceLineView(
                line: VoiceLine(
                    text: String(localized: "The microphone sends silence. Check that no other app is using it."),
                    symbol: "mic.badge.xmark"
                ),
                perform: perform
            )
        }
    }
}

private struct VoiceCaption: View {
    let text: String
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.isBesideWukong) private var isBesideWukong

    var body: some View {
        Text(verbatim: text)
            .font(.subheadline)
            .foregroundStyle(DCTheme.ink)
            .multilineTextAlignment(isBesideWukong ? .leading : .center)
            // The newest words stay in sight.
            .lineLimit(verticalSizeClass == .compact ? 1 : isBesideWukong ? 3 : 2)
            .truncationMode(.head)
            .accessibilityIdentifier("voiceTranscript")
            .modifier(VoiceWordsBacking())
    }
}

/// The one line above the bar. With an action all of it is a button.
struct VoiceLineView: View {
    let line: VoiceLine
    var detail: String?
    let perform: (VoiceLine.Action) -> Void

    var body: some View {
        if let action = line.action, let other = line.otherAction {
            VStack(spacing: 0) {
                words
                HStack(spacing: DCTheme.spacingL) {
                    way(other)
                    way(action)
                }
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(DCTheme.goldInk)
            .modifier(VoiceWordsBacking())
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("voiceLine")
        } else if let action = line.action {
            Button { perform(action) } label: {
                content(action)
                    .frame(minHeight: DCTheme.controlHeight)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("voiceLine")
        } else {
            content(nil)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("voiceLine")
        }
    }

    private func way(_ action: VoiceLine.Action) -> some View {
        Button { perform(action) } label: {
            Text(verbatim: action.title)
                .frame(minWidth: DCTheme.controlHeight, minHeight: DCTheme.controlHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("voiceLine-\(action)")
    }

    private var words: some View {
        HStack(spacing: DCTheme.spacingS) {
            if let symbol = line.symbol {
                Image(systemName: symbol).accessibilityHidden(true)
            }
            Text(verbatim: [line.text, detail].compactMap(\.self).joined(separator: " · "))
                .foregroundStyle(DCTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func content(_ action: VoiceLine.Action?) -> some View {
        HStack(spacing: DCTheme.spacingS) {
            words
            if let action, action.title != line.text {
                Text(verbatim: action.title)
                    .foregroundStyle(DCTheme.goldInk)
                    .layoutPriority(1)
            }
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(DCTheme.inkMuted)
        .modifier(VoiceWordsBacking())
    }
}

/// Enough of the surface behind the words to read them over any page.
private struct VoiceWordsBacking: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: DCTheme.radiusLg, style: .continuous)
        content
            .padding(.horizontal, DCTheme.spacingM)
            .padding(.vertical, 6)
            .background(DCTheme.surface.opacity(reduceTransparency ? 1 : colorScheme == .dark ? 0.72 : 0.6), in: shape)
            .background(.ultraThinMaterial, in: shape)
    }
}

/// Keeps the words the same distance from the bar while it morphs: the page's bottom inset only knows its two ends.
struct VoiceWordsFollowBar: ViewModifier {
    @ObservedObject var app: AppModel
    @ObservedObject var browser: ForumBrowserModel
    @ObservedObject var progressModel: BrowserBarProgressModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    /// Where the page's keyboard begins on the screen, and where the words would end without it.
    @State private var keyboardTop: CGFloat?
    @State private var restingBottom: CGFloat = 0

    /// Over the page's keyboard, where the pill floats too (`BrowserBarFontMetrics.hidesBottomBar`).
    private var keyboardOffset: CGFloat? {
        guard let keyboardTop, BrowserBarFontMetrics.hidesBottomBar(app: app, browser: browser) else { return nil }
        let hasPill = app.router.usesDrawer && app.settings.browserBarPosition.resolved(isSplit: false) == .bottom
        let pill = hasPill ? BrowserBarFontMetrics.bottomClearance(
            at: 1, safeAreaBottom: 0, isLandscape: verticalSizeClass == .compact, dynamicTypeSize: dynamicTypeSize
        ) : 0
        return min(0, keyboardTop - pill - DCTheme.spacingS - restingBottom)
    }

    private var offset: CGFloat {
        if let keyboardOffset { return keyboardOffset }
        guard app.router.usesDrawer, app.settings.browserBarPosition.resolved(isSplit: false) == .bottom,
              !reduceMotion, !browser.showsForumsHome,
              !BrowserBarFontMetrics.hidesBottomBar(app: app, browser: browser) else { return 0 }
        func clearance(_ progress: CGFloat) -> CGFloat {
            BrowserBarFontMetrics.bottomClearance(
                at: progress, safeAreaBottom: BrowserBarFontMetrics.normalSceneSafeAreaBottom(),
                isLandscape: verticalSizeClass == .compact, dynamicTypeSize: dynamicTypeSize
            )
        }
        return clearance(browser.isChromeMinimized ? 1 : 0) - clearance(min(1, max(0, progressModel.progress)))
    }

    func body(content: Content) -> some View {
        content.offset(y: offset)
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).maxY } action: { restingBottom = $0 }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
                let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect
                withDCAnimation(DCMotion.standard) { keyboardTop = frame?.minY }
            }
    }
}

/// Lifts a toast that rests in the place of voice's words to just above them.
struct AboveVoiceWords: ViewModifier {
    @ObservedObject var place: VoiceWordsPlace
    @State private var restingBottom: CGFloat = 0

    static func offset(wordsTop: CGFloat?, restingBottom: CGFloat) -> CGFloat {
        wordsTop.map { min(0, $0 - DCTheme.spacingS - restingBottom) } ?? 0
    }

    func body(content: Content) -> some View {
        content.offset(y: Self.offset(wordsTop: place.top, restingBottom: restingBottom))
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).maxY } action: { restingBottom = $0 }
    }
}

// MARK: - Wukong

/// Wukong on the bar's upper edge, always at the same place across, so he only moves up and down with the bar.
/// He takes no room: the bar doesn't know about him.
struct WukongPerch: View {
    @ObservedObject var app: AppModel
    let voice: VoiceController
    @ObservedObject var live: VoiceLiveState
    /// The pill has no room for what a slide does, so that stands where he does.
    var isPill = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.agentRingsCovered) private var covered
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    /// His feet, before the bar's middle (at its right in a right-to-left language): also the narrowest pill reaches
    /// under them.
    static let feetFromMiddle: CGFloat = 36
    static let height: CGFloat = 50
    static let landscapeHeight: CGFloat = 40
    /// He stands this tall in a picture of height 1.
    static let share: CGFloat = 47 / 66

    var body: some View {
        let mood = voice.mood
        let agent = app.browserAgent
        let isOn = app.settings.showsWukong && mood.voice != .off
        let scene = isOn
            ? WukongScene(session: agent, confirmations: agent.isRunning ? app.agentConfirmations.pending : [], voice: mood.voice)
            : WukongScene()
        let conditions = WukongStage.Conditions(
            scene: scene, reduceMotion: reduceMotion || mood.isStill, covered: covered,
            isAway: app.tabClosedToast != nil || app.isAIViewShown,
            holdsStill: mood.holdsStill(scene)
        )
        let height = (verticalSizeClass == .compact ? Self.landscapeHeight : Self.height) / Self.share
        WukongSpot(spot: .composer)
            .environment(\.wukongStage, voice.wukong)
            .frame(width: 72, height: height)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .onChange(of: conditions, initial: true) { voice.wukong.update(conditions) }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in
                voice.wukong.setInBackground(true)
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)) { _ in
                voice.wukong.setInBackground(false)
            }
            .opacity(isPill && live.slide?.direction != nil ? 0 : 1)
            #if DEBUG
            .overlay {
                // UI tests read where he is.
                if voice.wukong.isStanding, AssistantDebug.has("-dc-browse-debug") {
                    Color.clear
                        .accessibilityElement()
                        .accessibilityLabel(Text(verbatim: "\(mood.voice)"))
                        .accessibilityIdentifier("wukong")
                }
            }
            #endif
            .offset(x: -Self.feetFromMiddle, y: 1 - height)
    }
}

private extension EnvironmentValues {
    /// Half the width, so more lines.
    @Entry var isBesideWukong = false
}

/// The words beside him while he stands there, in the middle without him.
private struct WukongsWords: ViewModifier {
    @ObservedObject var app: AppModel
    let voice: VoiceController
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    /// With the bar at the top the words stay at the bottom, and he with them.
    private var standsHere: Bool {
        !app.router.usesDrawer || app.settings.browserBarPosition.resolved(isSplit: false) == .top
    }

    func body(content: Content) -> some View {
        let isStanding = voice.wukong.isStanding
        let height = verticalSizeClass == .compact ? WukongPerch.landscapeHeight : WukongPerch.height
        // Half the width is too little for the largest text: it goes over his head.
        let isBeside = isStanding && !dynamicTypeSize.isAccessibilitySize
        HStack(spacing: 0) {
            if isBeside { Color.clear.frame(maxWidth: .infinity, maxHeight: 1) }
            content
                .environment(\.isBesideWukong, isBeside)
                .frame(maxWidth: .infinity, alignment: isBeside ? .leading : .center)
        }
        .frame(minHeight: isBeside ? height : nil)
        .padding(.bottom, isStanding && !isBeside ? height + DCTheme.spacingXS : 0)
        .overlay(alignment: .bottom) {
            if standsHere { WukongPerch(app: app, voice: voice, live: voice.live).frame(height: 0, alignment: .top) }
        }
        .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: isStanding)
    }
}

#if DEBUG
/// Developer path: typed turns instead of speech.
private struct VoiceDebugField: View {
    let voice: VoiceController
    @ObservedObject var session: VoiceSession
    @State private var draft = ""

    var body: some View {
        HStack(spacing: DCTheme.spacingS) {
            TextField(text: $draft) {
                Text(verbatim: "Type instead of speaking")
            }
            .textFieldStyle(.roundedBorder)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.send)
            .onSubmit(send)
            .accessibilityIdentifier("voiceTextField")
            Button(action: send) {
                Image(systemName: "arrow.up.circle.fill").font(.title3)
            }
            .buttonStyle(DCIconButtonStyle())
            .disabled(draft.trimmingCharacters(in: .whitespaces).isEmpty || !session.state.isActive)
            .accessibilityLabel(Text(verbatim: "Send"))
            .accessibilityIdentifier("voiceTextSend")
        }
    }

    private func send() {
        if VoiceDebug.speaksTypedInput {
            voice.handleDebugTypedInput(draft)
        } else {
            session.sendText(draft)
        }
        draft = ""
    }
}
#endif
