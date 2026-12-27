import SwiftUI

// Settings › Voice › How the gestures work: the four gestures of the gold ring and the address bar, each with a
// small moving picture. Nothing is taught while someone talks, so this page is the one place for it.

enum VoiceGesture: CaseIterable, Identifiable {
    case tap, pull, slideRight, slideLeft

    var id: Self { self }

    func title(barOnTop: Bool) -> String {
        switch self {
        case .tap: String(localized: "Tap the gold ring", comment: "Voice gestures page: a gesture")
        case .pull: barOnTop
            ? String(localized: "Pull the gold ring down", comment: "Voice gestures page: a gesture, with the address bar at the top")
            : String(localized: "Pull the gold ring up", comment: "Voice gestures page: a gesture")
        case .slideRight: String(localized: "While you talk, slide right on the address bar, all the way", comment: "Voice gestures page: a gesture")
        case .slideLeft: String(localized: "Slide left, all the way", comment: "Voice gestures page: a gesture, after the same to the right")
        }
    }

    var effect: String {
        switch self {
        case .tap: String(localized: "Starts talking", comment: "Voice gestures page: what tapping the gold ring does")
        case .pull: String(localized: "Opens the chat, also while you talk", comment: "Voice gestures page: what pulling the gold ring does")
        case .slideRight: String(localized: "Mutes the microphone. Slide again to turn it on.", comment: "Voice gestures page: what sliding right on the address bar does")
        case .slideLeft: String(localized: "Ends voice", comment: "Voice gestures page: what sliding left on the address bar does")
        }
    }
}

struct SettingsGesturesPage: View {
    @ObservedObject var app: AppModel
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var barOnTop: Bool { app.settings.browserBarPosition.resolved(isSplit: false) == .top }

    var body: some View {
        Form {
            Section {
                ForEach(VoiceGesture.allCases) { gesture in
                    row(gesture)
                }
            } footer: {
                Text("While muted, voice can’t hear you: turn the microphone on by hand.", comment: "Voice gestures page: footer")
            }
        }
        .formStyle(.grouped)
    }

    private func row(_ gesture: VoiceGesture) -> some View {
        // Large text needs the whole width: the picture goes above it.
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: DCTheme.spacingM))
            : AnyLayout(HStackLayout(spacing: DCTheme.spacingL))
        return layout {
            VoiceGesturePicture(gesture: gesture, barOnTop: barOnTop)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: gesture.title(barOnTop: barOnTop))
                    .font(.headline)
                    .foregroundStyle(DCTheme.ink)
                Text(verbatim: gesture.effect)
                    .font(.subheadline)
                    .foregroundStyle(DCTheme.inkMuted)
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, DCTheme.spacingXS)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("voiceGesture-\(gesture)")
    }
}

/// The moment a picture shows: a finger that rests, moves and stays, over and over.
struct VoiceGestureMoment: Equatable {
    static let period: TimeInterval = 2.4

    /// 0 where the finger starts, 1 at the end of its way.
    var travel: CGFloat
    /// 0 off the glass, 1 pressed.
    var press: CGFloat

    init(_ gesture: VoiceGesture, at time: TimeInterval) {
        let t = time.truncatingRemainder(dividingBy: Self.period) / Self.period
        func ramp(_ from: Double, _ to: Double) -> CGFloat {
            let x = min(1, max(0, (t - from) / (to - from)))
            return x * x * (3 - 2 * x)
        }
        if gesture == .tap {
            travel = 0
            press = ramp(0.3, 0.45) - ramp(0.45, 0.6)
        } else {
            travel = ramp(0.15, 0.62)
            // The finger lifts at the end, before the next round.
            press = ramp(0, 0.1) - ramp(0.85, 0.97)
        }
    }

    /// Reduce Motion: one still picture that says it all, the finger well on its way.
    static func still(_ gesture: VoiceGesture) -> VoiceGestureMoment {
        VoiceGestureMoment(gesture, at: (gesture == .tap ? 0.45 : 0.5) * period)
    }
}

private struct VoiceGesturePicture: View {
    let gesture: VoiceGesture
    let barOnTop: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let size = CGSize(width: 118, height: 78)
    private static let bar = CGSize(width: 98, height: 26)
    private static let finger: CGFloat = 22

    private var slides: Bool { gesture == .slideRight || gesture == .slideLeft }

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: reduceMotion)) { timeline in
            picture(reduceMotion ? .still(gesture) : VoiceGestureMoment(gesture, at: timeline.date.timeIntervalSinceReferenceDate))
        }
        .frame(width: Self.size.width, height: Self.size.height)
        .background(DCTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        // Right mutes and left ends in every language. The ring's side is mirrored with the bar.
        .environment(\.layoutDirection, slides ? .leftToRight : layoutDirection)
        .accessibilityHidden(true)
    }

    @Environment(\.layoutDirection) private var layoutDirection

    private func picture(_ moment: VoiceGestureMoment) -> some View {
        ZStack(alignment: barOnTop ? .top : .bottom) {
            Color.clear
            bar(moment)
                .overlay(alignment: slides ? .leading : .trailing) { finger(moment) }
                .padding(.vertical, 12)
        }
    }

    private func bar(_ moment: VoiceGestureMoment) -> some View {
        Capsule()
            .fill(DCTheme.surface)
            .overlay(alignment: gesture == .slideLeft ? .trailing : .leading) {
                if slides {
                    Rectangle()
                        .fill(gesture == .slideLeft ? DCTheme.cinnabar : DCTheme.borderStrong)
                        .frame(width: Self.finger + 4 + moment.travel * (Self.bar.width - Self.finger - 4))
                }
            }
            .clipShape(Capsule())
            .overlay {
                if slides { Capsule().inset(by: -1.25).stroke(DCTheme.gold, lineWidth: 2.5) }
            }
            .overlay(alignment: .trailing) {
                if !slides {
                    Circle().strokeBorder(DCTheme.gold, lineWidth: 2.5).frame(width: 18, height: 18).padding(.trailing, 4)
                }
            }
            .frame(width: Self.bar.width, height: Self.bar.height)
    }

    private func finger(_ moment: VoiceGestureMoment) -> some View {
        let way = Self.bar.width - Self.finger - 4
        let x: CGFloat = switch gesture {
        case .tap, .pull: 0
        case .slideRight: moment.travel * way
        case .slideLeft: (1 - moment.travel) * way
        }
        let y = gesture == .pull ? moment.travel * 36 * (barOnTop ? 1 : -1) : 0
        return Circle()
            .fill(DCTheme.ink.opacity(0.15 + 0.35 * moment.press))
            .overlay {
                // A still picture has no direction of its own.
                if reduceMotion, let arrow {
                    Image(systemName: arrow).font(.system(size: 11, weight: .bold)).foregroundStyle(DCTheme.surface)
                }
            }
            .frame(width: Self.finger, height: Self.finger)
            .scaleEffect(1.25 - 0.25 * moment.press)
            .padding(.horizontal, 2)
            .offset(x: x, y: y)
    }

    private var arrow: String? {
        switch gesture {
        case .tap: nil
        case .pull: barOnTop ? "arrow.down" : "arrow.up"
        case .slideRight: "arrow.right"
        case .slideLeft: "arrow.left"
        }
    }
}
