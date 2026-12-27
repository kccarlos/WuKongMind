import SwiftUI
import UIKit

// The one Wukong of an Agent panel, on screen: `WukongStage` runs the player and decides which of three
// places shows him (the middle of the empty panel, the way down, the composer's top edge). Core Animation
// steps the frames of a clip, so nothing runs per frame on the main thread and SwiftUI redraws nothing.

@MainActor
@Observable
final class WukongStage {
    enum Spot { case middle, flight, composer }

    /// What the panel knows, in one value: a change is one update.
    struct Conditions: Equatable {
        var scene = WukongScene()
        var session: ObjectIdentifier?
        /// The keyboard is up for the composer: he goes with the status line.
        var keyboardUp = false
        var reduceMotion = false
        /// The tab overview is over the panel.
        var covered = false
        /// Something takes his place (a notice): he ducks, quickly.
        var isAway = false
        /// Nothing has happened for a while: he finishes what he does and holds that pose.
        var holdsStill = false
    }

    struct Picture: Equatable {
        let spot: Spot
        let clip: WukongClip
        let row: Int
        /// Nil: a still.
        let segment: WukongPlayer.Segment?
        let frame: Int

        var sheet: String { clip.sheet(row: row) }
    }

    /// Room for him at the start of the strip above the composer.
    static let clearance: CGFloat = 64
    /// The picture he is drawn in; he stands about 47 pt tall in it.
    static let smallHeight: CGFloat = 66
    static let bigHeight: CGFloat = 158
    /// Sending clears the empty panel a moment before or after the run starts.
    private static let launchGrace: TimeInterval = 0.5

    /// He is on the composer or on his way there: what stands in the strip leaves him room.
    private(set) var isStanding = false
    /// He moves, so the rings of the panel stand still.
    private(set) var isPerforming = false

    @ObservationIgnored private(set) var picture: Picture?
    @ObservationIgnored private(set) var player: WukongPlayer?
    @ObservationIgnored private var director = WukongDirector()
    @ObservationIgnored private var conditions = Conditions()
    @ObservationIgnored private var asked = WukongState.none
    @ObservationIgnored private var launchDeadline: TimeInterval?

    @ObservationIgnored private var views: [Spot: WeakSprite] = [:]
    @ObservationIgnored private var launchPoint: CGPoint?
    @ObservationIgnored private let sheets = WukongSheets()

    @ObservationIgnored private let clock: () -> TimeInterval
    /// Tests move their own clock and call `advance`.
    @ObservationIgnored private let wakesItself: Bool
    @ObservationIgnored private var inBackground = false
    @ObservationIgnored private var isSettled = false
    @ObservationIgnored private var pausedAt: TimeInterval?
    @ObservationIgnored private var pausedFor: TimeInterval = 0
    @ObservationIgnored private var wake: Task<Void, Never>?
    @ObservationIgnored private(set) var nextWake: TimeInterval?

    private struct WeakSprite { weak var view: WukongSpriteView? }

    init(clock: @escaping () -> TimeInterval = CACurrentMediaTime, wakesItself: Bool = true) {
        self.clock = clock
        self.wakesItself = wakesItself
        sheets.onReady = { [weak self] in self?.render(force: true) }
    }

    deinit { wake?.cancel() }

    /// Stands still while paused, so he goes on from where he was.
    var now: TimeInterval { (pausedAt ?? clock()) - pausedFor }

    // MARK: What happens around him

    func update(_ new: Conditions) {
        if new.session != conditions.session {
            // Another conversation: nothing of the last one goes on here.
            director = WukongDirector()
            player?.cut()
            asked = .none
        }
        conditions = new
        isSettled = false
        setPaused()
        advance()
    }

    func setInBackground(_ value: Bool) {
        guard value != inBackground else { return }
        inBackground = value
        setPaused()
        advance()
        // The system drops running animations in the background.
        if !value { render(force: true) }
    }

    private func setPaused() {
        let paused = conditions.covered || inBackground || isSettled
        if paused, pausedAt == nil {
            pausedAt = clock()
        } else if !paused, let since = pausedAt {
            pausedFor += clock() - since
            pausedAt = nil
        }
    }

    func arrived(_ view: WukongSpriteView) {
        // Another layout took over (a turned iPad): never two of him.
        if let old = views[view.spot]?.view, old !== view { old.clear(fading: false) }
        views[view.spot] = WeakSprite(view: view)
        advance()
        render(force: true)
    }

    /// Called while the view is still in its window.
    func leaving(_ view: WukongSpriteView) {
        guard views[view.spot]?.view === view else { return }
        views[view.spot] = nil
        switch view.spot {
        case .middle:
            launchPoint = view.feetInWindow
        case .composer:
            // The footer went (History, or the panel closed): a later one starts afresh.
            director = WukongDirector()
            player?.cut()
            asked = .none
        case .flight:
            break
        }
        advance()
    }

    // MARK: Time

    func advance() {
        let now = now
        var wakeAt: TimeInterval?
        func wake(by time: TimeInterval?) {
            guard let time else { return }
            wakeAt = min(wakeAt ?? time, time)
        }

        let (wish, until) = director.wish(for: conditions.isAway ? WukongScene() : conditions.scene, at: now)
        wake(by: until)
        let inMiddle = views[.middle]?.view != nil && wish == .none

        if conditions.reduceMotion {
            player?.cut()
            asked = .none
            launchDeadline = nil
            if inMiddle {
                picture = still(.hello, at: .middle)
            } else if wish == .none || conditions.keyboardUp || views[.composer]?.view == nil {
                picture = nil
            } else {
                // The jump has no still of its own: he stands.
                picture = still(.loop(wish == .cheer ? .rest : wish), at: .composer)
            }
        } else if inMiddle || views[.composer]?.view != nil, preparePlayer() {
            movePlayer(toward: wish, inMiddle: inMiddle, now: now, wake: wake(by:))
            if conditions.holdsStill, until == nil, player?.segment?.isLoop == true, player?.nextEvent == nil {
                isSettled = true
                setPaused()
            }
            picture = player?.segment.map { segment in
                Picture(spot: spot(of: segment.clip), clip: segment.clip, row: segment.row,
                        segment: isPaused ? nil : segment, frame: player?.frame(at: now) ?? 0)
            }
            wake(by: player?.nextEvent)
            // The composer may still be moving: aim again on the way.
            if picture?.clip == .tumble { wake(by: now + 0.1) }
        } else {
            picture = nil
        }

        let standing = picture != nil && picture?.spot != .middle
        if isStanding != standing { isStanding = standing }
        let performing = standing && picture?.segment != nil
        if isPerforming != performing { isPerforming = performing }
        render()
        schedule(at: isPaused ? nil : wakeAt)
    }

    private var isPaused: Bool { pausedAt != nil }

    private func preparePlayer() -> Bool {
        if player == nil { player = WukongCatalog.bundled.map(WukongPlayer.init(catalog:)) }
        return player != nil
    }

    private func movePlayer(toward wish: WukongState, inMiddle: Bool, now: TimeInterval, wake: (TimeInterval?) -> Void) {
        let waving = player?.segment?.clip == .hello && player?.isLaunching == false
        if inMiddle {
            launchDeadline = nil
            asked = .none
            if !waving { player?.wave(at: now) }
            return
        }
        if waving {
            // The empty panel is going. With a run he comes down to the composer; without one he is gone.
            if wish != .none, !conditions.keyboardUp, views[.composer]?.view != nil {
                launchPoint = views[.middle]?.view?.feetInWindow ?? launchPoint
                launchDeadline = nil
                player?.launch(at: now)
            } else if now < launchDeadline ?? .infinity {
                launchDeadline = launchDeadline ?? now + Self.launchGrace
                wake(launchDeadline)
                return
            } else {
                launchDeadline = nil
                player?.cut()
            }
        }
        if conditions.keyboardUp {
            player?.cut()
            asked = .none
            return
        }
        player?.step(at: now)
        if wish != asked {
            asked = wish
            player?.ask(wish, inHurry: conditions.isAway, at: now)
        }
        player?.step(at: now)
    }

    private func still(_ clip: WukongClip, at spot: Spot) -> Picture {
        Picture(spot: spot, clip: clip, row: 0, segment: nil, frame: 0)
    }

    private func spot(of clip: WukongClip) -> Spot {
        switch clip {
        case .hello: player?.isLaunching == true ? .flight : .middle
        case .tumble: .flight
        default: .composer
        }
    }

    private func schedule(at time: TimeInterval?) {
        nextWake = time
        wake?.cancel()
        wake = nil
        guard wakesItself, let time else { return }
        let delay = max(0, time - now)
        wake = Task { [weak self] in
            guard (try? await Task.sleep(for: .seconds(delay), tolerance: .zero)) != nil else { return }
            self?.advance()
        }
    }

    // MARK: Drawing

    @ObservationIgnored private var shown: (picture: Picture, target: CGPoint?)?

    private func render(force: Bool = false) {
        guard views.values.contains(where: { $0.view != nil }) else {
            sheets.keep([])
            shown = nil
            return
        }
        guard let picture, let info = WukongCatalog.bundled?.info(picture.clip) else {
            sheets.keep([])
            shown = nil
            for sprite in views.values { sprite.view?.clear(fading: conditions.keyboardUp && !conditions.reduceMotion) }
            return
        }
        sheets.keep([picture.sheet] + (conditions.reduceMotion ? [] : player?.upcoming ?? []))
        guard let image = sheets.image(picture.sheet), let view = views[picture.spot]?.view else {
            // Not decoded yet: he holds the pose he is in, which is where the next clip starts.
            if let shown, shown.picture != picture { views[shown.picture.spot]?.view?.freeze() }
            return
        }
        var target: CGPoint?
        if picture.clip == .tumble { target = views[.composer]?.view?.feetInWindow }
        if !force, let shown, shown.picture == picture, isNear(shown.target, target) { return }
        shown = (picture, target)

        let path: WukongSpriteView.Path? = picture.spot == .flight ? launchPoint.map { start in
            WukongSpriteView.Path(from: view.convert(start, from: nil), to: target.map { view.convert($0, from: nil) })
        } : nil
        view.show(image, info: info, picture: picture, elapsed: now - (picture.segment?.start ?? now), path: path)
        for (spot, sprite) in views where spot != picture.spot { sprite.view?.clear(fading: false) }
    }

    private func isNear(_ a: CGPoint?, _ b: CGPoint?) -> Bool {
        guard let a, let b else { return a == b }
        return abs(a.x - b.x) < 0.5 && abs(a.y - b.y) < 0.5
    }
}

// MARK: - Sheets

/// Decoded sheets: only what is on screen and what comes next, decoded off the main thread.
@MainActor
private final class WukongSheets {
    var onReady: () -> Void = {}
    private var ready: [String: CGImage] = [:]
    private var loading: [String: Task<Void, Never>] = [:]

    func image(_ name: String) -> CGImage? { ready[name] }

    func keep(_ names: [String]) {
        ready = ready.filter { names.contains($0.key) }
        for (name, task) in loading where !names.contains(name) {
            task.cancel()
            loading[name] = nil
        }
        for name in names where ready[name] == nil && loading[name] == nil {
            loading[name] = Task { [weak self] in
                let image = await Self.decode(name)
                guard !Task.isCancelled, let self else { return }
                self.loading[name] = nil
                guard let image = image?.cgImage else { return }
                self.ready[name] = image
                self.onReady()
            }
        }
    }

    private nonisolated static func decode(_ name: String) async -> UIImage? {
        await Task.detached(priority: .userInitiated) {
            guard let url = Bundle.main.url(forResource: name, withExtension: "webp", subdirectory: WukongCatalog.folder) else { return nil }
            return UIImage(contentsOfFile: url.path)?.preparingForDisplay()
        }.value
    }
}

// MARK: - Views

final class WukongSpriteView: UIView {
    /// The way down from the empty panel, in this view's points.
    struct Path { let from: CGPoint; let to: CGPoint? }

    let spot: WukongStage.Spot
    private weak var stage: WukongStage?
    private let sprite = CALayer()
    private var drawnHeight: CGFloat = 0

    init(spot: WukongStage.Spot, stage: WukongStage?) {
        self.spot = spot
        self.stage = stage
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        accessibilityElementsHidden = true
        layer.addSublayer(sprite)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    /// Where his feet stand.
    private var feet: CGPoint {
        switch spot {
        case .middle: CGPoint(x: bounds.midX, y: bounds.maxY - 1.5)
        case .composer: CGPoint(x: bounds.midX, y: bounds.maxY)
        case .flight: .zero
        }
    }

    /// Of the picture he is drawn in.
    private var height: CGFloat {
        spot == .composer ? (bounds.height > 0 ? bounds.height : WukongStage.smallHeight) : WukongStage.bigHeight
    }

    var feetInWindow: CGPoint? { window == nil ? nil : convert(feet, to: nil) }

    override func willMove(toWindow newWindow: UIWindow?) {
        super.willMove(toWindow: newWindow)
        if newWindow == nil, window != nil { stage?.leaving(self) }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { stage?.arrived(self) }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard spot != .flight else { return }
        withoutActions { sprite.position = feet }
        // Its height is his: a turned phone makes him smaller.
        if spot == .composer, sprite.contents != nil, drawnHeight != height { stage?.arrived(self) }
    }

    func clear(fading: Bool) {
        guard sprite.contents != nil else { return }
        if fading {
            let fade = CATransition()
            fade.type = .fade
            fade.duration = 0.15
            layer.add(fade, forKey: "fade")
        }
        withoutActions {
            sprite.removeAllAnimations()
            sprite.contents = nil
        }
    }

    /// Stays in the pose on screen.
    func freeze() {
        guard sprite.animation(forKey: "frames") != nil else { return }
        let pose = sprite.presentation()?.contentsRect ?? sprite.contentsRect
        withoutActions {
            sprite.contentsRect = pose
            sprite.removeAnimation(forKey: "frames")
        }
    }

    func show(_ image: CGImage, info: WukongClipInfo, picture: WukongStage.Picture, elapsed: TimeInterval, path: Path?) {
        let height = height
        drawnHeight = height
        let (x, y, width, tall) = (info.rect[0], info.rect[1], info.rect[2], info.rect[3])
        withoutActions {
            sprite.removeAllAnimations()
            sprite.contents = image
            // Anchored at the feet, so every clip stands on the same point whatever its size.
            sprite.anchorPoint = CGPoint(x: -x / width, y: -y / tall)
            sprite.bounds = CGRect(x: 0, y: 0, width: width * height, height: tall * height)
            sprite.position = path?.from ?? feet
            sprite.transform = CATransform3DIdentity
            guard let segment = picture.segment else {
                sprite.contentsRect = Self.cell(picture.frame, info: info)
                if picture.clip == .tumble, let path {
                    let (point, scale) = Self.place(on: path, at: Double(picture.frame) / Double(info.frames))
                    sprite.position = point
                    sprite.transform = CATransform3DMakeScale(scale, scale, 1)
                }
                return
            }
            let begin = sprite.convertTime(CACurrentMediaTime(), from: nil) - elapsed
            let frames = Array(segment.firstFrame..<info.frames)
            sprite.contentsRect = Self.cell(frames.last ?? 0, info: info)
            add("frames", "contentsRect", frames.map { NSValue(cgRect: Self.cell($0, info: info)) },
                steps: true, segment: segment, begin: begin)
            if picture.clip == .tumble, let path {
                let places = (0...30).map { step in
                    let first = Double(segment.firstFrame) / Double(info.frames)
                    return Self.place(on: path, at: first + (1 - first) * Double(step) / 30)
                }
                sprite.position = places[30].point
                sprite.transform = CATransform3DMakeScale(places[30].scale, places[30].scale, 1)
                add("position", "position", places.map { NSValue(cgPoint: $0.point) }, segment: segment, begin: begin)
                add("scale", "transform.scale", places.map { NSNumber(value: $0.scale) }, segment: segment, begin: begin)
            }
        }
    }

    private func add(
        _ key: String, _ path: String, _ values: [Any], steps: Bool = false,
        segment: WukongPlayer.Segment, begin: CFTimeInterval
    ) {
        let animation = CAKeyframeAnimation(keyPath: path)
        animation.values = values
        if steps {
            animation.calculationMode = .discrete
            // One time more than frames: each frame's start, then the end.
            animation.keyTimes = (0...values.count).map { NSNumber(value: Double($0) / Double(values.count)) }
        }
        animation.duration = segment.duration
        animation.beginTime = begin
        animation.repeatCount = segment.isLoop ? .infinity : 1
        animation.fillMode = .both
        animation.isRemovedOnCompletion = false
        animation.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 60, preferred: 60)
        sprite.add(animation, forKey: key)
    }

    /// One frame's part of the sheet.
    static func cell(_ frame: Int, info: WukongClipInfo) -> CGRect {
        let lines = (info.frames + info.cols - 1) / info.cols * (info.rows ?? 1)
        let size = CGSize(width: 1 / Double(info.cols), height: 1 / Double(lines))
        return CGRect(x: Double(frame % info.cols) * size.width, y: Double(frame / info.cols) * size.height,
                      width: size.width, height: size.height)
    }

    /// He crouches first, then falls in a curve and shrinks to the size he has on the composer.
    static func place(on path: Path, at progress: Double) -> (point: CGPoint, scale: Double) {
        guard let end = path.to else { return (path.from, 1) }
        let way = min(1, max(0, (progress - 0.18) / 0.58))
        let smooth = way * way * (3 - 2 * way)
        return (
            CGPoint(x: path.from.x + (end.x - path.from.x) * way, y: path.from.y + (end.y - path.from.y) * way * way),
            1 + (WukongStage.smallHeight / WukongStage.bigHeight - 1) * smooth
        )
    }

    private func withoutActions(_ change: () -> Void) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        change()
        CATransaction.commit()
    }
}

extension EnvironmentValues {
    /// Set by the Agent panel; nil elsewhere.
    @Entry var wukongStage: WukongStage?
}

/// A place where he can be shown. VoiceOver reads the words beside him, not him.
struct WukongSpot: UIViewRepresentable {
    let spot: WukongStage.Spot
    @Environment(\.wukongStage) private var stage

    func makeUIView(context: Context) -> WukongSpriteView { WukongSpriteView(spot: spot, stage: stage) }
    func updateUIView(_ view: WukongSpriteView, context: Context) {}
}

extension WukongScene {
    /// A deletion or cross-site question is not acted out: he stands.
    @MainActor
    init(session: BrowserAgentSession, confirmations: [AgentConfirmation], voice: Voice) {
        self.init(
            runState: session.runState,
            runningTool: session.runs.last?.toolCalls.last(where: \.isRunning),
            needsYou: confirmations.contains { $0.kind != nil },
            isPaused: !confirmations.isEmpty
        )
        self.voice = voice
    }

    init(runState: BrowserAgentRunState, runningTool: BrowserAgentToolCallRow?, needsYou: Bool, isPaused: Bool) {
        self.init()
        switch runState {
        case .running:
            self.needsYou = needsYou
            work = if isPaused { .paused } else if let runningTool { Self.reads(runningTool) ? .reading : .acting } else { .thinking }
        case .completed: ending = .done
        case .failed, .stepLimitReached, .stopped: ending = .ended
        case .idle: break
        }
    }

    private static func reads(_ row: BrowserAgentToolCallRow) -> Bool {
        if row.toolName == "read_page" { return true }
        return row.toolName == "tabs"
            && (try? JSONValue.parseObjectJSON(row.argumentsJSON))?["action"]?.stringValue == "read"
    }
}

/// He on the composer's top edge. Reads the run by itself, so a step re-renders this and not the footer.
struct WukongStand: View {
    let session: BrowserAgentSession
    let gate: AgentConfirmationGate
    let mood: VoiceMood
    let keyboardUp: Bool
    @Environment(\.wukongStage) private var stage
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.agentRingsCovered) private var covered

    var body: some View {
        let scene = WukongScene(session: session, confirmations: session.isRunning ? gate.pending : [], voice: mood.voice)
        let conditions = WukongStage.Conditions(
            scene: scene, session: ObjectIdentifier(session), keyboardUp: keyboardUp,
            reduceMotion: reduceMotion || (mood.voice != .off && mood.isStill), covered: covered,
            holdsStill: mood.holdsStill(scene)
        )
        WukongSpot(spot: .composer)
            .frame(width: 72, height: WukongStage.smallHeight)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .onChange(of: conditions, initial: true) { stage?.update(conditions) }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in
                stage?.setInBackground(true)
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)) { _ in
                stage?.setInBackground(false)
            }
    }
}

/// Leaves him room at the start of a row in the strip while he is there; the row takes it back when he goes.
struct WukongClearance: ViewModifier {
    @Environment(\.wukongStage) private var stage
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        let isStanding = stage?.isStanding == true
        content
            .padding(.leading, isStanding ? WukongStage.clearance : 0)
            .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: isStanding)
    }
}
