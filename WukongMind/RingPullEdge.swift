import SwiftUI

// iOS doesn't let an app pull its own sheet out by hand. So while a finger pulls the gold ring, this edge of the
// drawer follows it, and the real drawer opens on release.

/// The pull under way. Its own object: it changes on every touch move, and only the edge looks at it.
@MainActor
final class RingPullModel: ObservableObject {
    @Published private(set) var pull: RingPull?

    func show(_ pull: RingPull?, reduceMotion: Bool) {
        let next = pull.flatMap { $0.phase == .pulling ? $0 : nil }
        guard next != self.pull else { return }
        if next == nil {
            withAnimation(DCMotion.respecting(reduceMotion)) { self.pull = nil }
        } else {
            self.pull = next
        }
    }
}

struct RingPullEdge: View {
    @ObservedObject var model: RingPullModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            Color.clear
            edge
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        // The screen turned: the pull is over, also under a finger that rests.
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _ in
            model.show(nil, reduceMotion: true)
        }
    }

    @ViewBuilder
    private var edge: some View {
        if let pull = model.pull {
            let onTop = pull.pullsDown
            VStack(spacing: DCTheme.spacingS) {
                if onTop { Spacer(minLength: 0) }
                if !onTop { grabber }
                Text(pull.opensOnRelease
                    ? String(localized: "Let go to open the chat", comment: "On the edge that follows the finger while the gold ring is pulled far enough")
                    : String(localized: "Chat", comment: "Browser menu row and the edge that follows the finger: the chat with the Agent"))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(pull.opensOnRelease ? DCTheme.goldInk : DCTheme.inkMuted)
                    .lineLimit(1)
                    .minimumScaleFactor(0.6)
                if onTop { grabber } else { Spacer(minLength: 0) }
            }
            .padding(.vertical, DCTheme.spacingS)
            .frame(maxWidth: .infinity)
            .frame(height: RingPull.edgeHeight(for: pull.distance))
            .background(DCTheme.surface, in: shape(onTop: onTop))
            .overlay { shape(onTop: onTop).stroke(DCTheme.hairline, lineWidth: DCTheme.hairlineWidth) }
            .clipShape(shape(onTop: onTop))
            .frame(maxHeight: .infinity, alignment: onTop ? .top : .bottom)
            .ignoresSafeArea()
            .transition(DCMotion.slide(onTop ? .top : .bottom, reduceMotion: reduceMotion))
        }
    }

    private var grabber: some View {
        Capsule().fill(DCTheme.borderStrong).frame(width: 36, height: 5)
    }

    private func shape(onTop: Bool) -> UnevenRoundedRectangle {
        let radius = DCTheme.radiusSheet
        return onTop
            ? UnevenRoundedRectangle(bottomLeadingRadius: radius, bottomTrailingRadius: radius, style: .continuous)
            : UnevenRoundedRectangle(topLeadingRadius: radius, topTrailingRadius: radius, style: .continuous)
    }
}
