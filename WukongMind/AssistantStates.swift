import SwiftUI

// The Assistant's page-state cards
// and the small pieces the assistant screens share: forum icon, mode
// switcher, provider setup card, progress bar, typing indicator.

extension AssistantMode {
    /// Visible title; the accessibility tree uses `accessibilityTitle`.
    var title: String {
        switch self {
        case .summary: String(localized: "Summary", comment: "Assistant mode: the topic's AI summary")
        case .browserAgent:
            String(
                localized: "assistantMode.browserAgent",
                defaultValue: "Agent",
                comment: "Browser agent mode title in the AI drawer header and mode switcher"
            )
        }
    }

    /// The name in the accessibility tree ("Summary", "Chat", "Agent" in
    /// English, as the UI tests expect), translated for VoiceOver.
    var accessibilityTitle: String {
        switch self {
        case .summary: String(localized: "Summary", comment: "Assistant mode: the topic's AI summary")
        case .browserAgent: title
        }
    }

    /// Used when the full titles don't fit the mode switcher.
    var shortTitle: String {
        switch self {
        case .summary: String(localized: "Summary", comment: "Assistant mode: the topic's AI summary")
        case .browserAgent: title
        }
    }

    var systemImage: String {
        switch self {
        case .summary: "text.alignleft"
        case .browserAgent: "sparkles"
        }
    }

    var tint: Color {
        switch self {
        case .summary: DCTheme.summaryTint
        case .browserAgent: DCTheme.agentTint
        }
    }
}

// MARK: - Forum icon

/// A forum's favicon, or a colored monogram when it has none (or offline).
struct AssistantForumIcon: View {
    let siteURL: String?
    let name: String
    var iconURL: URL?
    var size: CGFloat = 28

    init(forum: Forum?, size: CGFloat = 28) {
        siteURL = forum?.siteURL
        name = forum?.displayName ?? "WukongMind"
        iconURL = ForumIconPolicy.loadsRemoteIcons ? forum?.iconURL : nil
        self.size = size
    }

    private var tint: Color {
        siteURL.map(DCTheme.forumTint(for:)) ?? DCTheme.goldInk
    }

    private var monogram: String {
        let letters = name.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }
        return letters.first.map { String($0).uppercased() } ?? "D"
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.26, style: .continuous)
        ZStack {
            if siteURL == nil {
                BrandMark(size: size)
            } else {
                shape.fill(tint)
                Text(monogram)
                    .font(.system(size: size * 0.5, weight: .bold, design: .rounded))
                    .foregroundStyle(.white)
                if let iconURL {
                    AsyncImage(url: iconURL) { phase in
                        if let image = phase.image {
                            image.resizable().scaledToFit()
                                .padding(size * 0.08)
                                .background(Color.white)
                        }
                    }
                    .clipShape(shape)
                }
            }
        }
        .frame(width: size, height: size)
        .overlay { shape.stroke(Color.primary.opacity(0.08)) }
        .accessibilityHidden(true)
    }
}

// MARK: - Mode switcher

// MARK: - Provider setup

struct ProviderSetupModel: Equatable {
    let role: ModelRole
    let title: String
    let detail: String
    let action: ModelSetupAction
    let alternatives: [FavoriteModel]

    @MainActor
    init(app: AppModel, role: ModelRole, appleIntelligence: AppleIntelligenceStatus? = nil) {
        self.role = role
        let ai = appleIntelligence ?? app.appleIntelligenceStatus
        let selection = app.selection(for: role)
        let readiness = app.settings.readiness(for: role, appleIntelligence: ai)
        self.action = ModelSetupAction(readiness, provider: selection.provider)
        self.alternatives = ModelFavorites.readyAlternatives(settings: app.settings, role: role, appleIntelligence: ai)
        if role == .browserAgent, readiness == .needsModel {
            self.title = String(localized: "Choose a model for the agent", comment: "Browser agent setup card title when no model has been selected yet")
        } else if role == .browserAgent, readiness == .needsKey {
            self.title = String(localized: "\(selection.provider.displayName) needs an API key", comment: "Browser agent setup card title when the selected provider has no API key")
        } else {
            let model = selection.provider.isAppleIntelligence ? (ai.backend?.displayName ?? "") : selection.model
            let summary = (role == .browserAgent && app.settings.configuredBrowserAgentModel == nil)
                ? String(localized: "No model chosen", comment: "Settings › AI models: no browser agent model selected yet")
                : (model.isEmpty ? selection.provider.displayName : "\(selection.provider.displayName) · \(model)")
            self.title = String(
                localized: "\(summary) isn’t ready",
                comment: "Model not ready card title. The placeholder is a provider and model, e.g. Google Gemini · gemini-flash."
            )
        }
        var lines: [String] = []
        if case .appleIntelligence(let reason) = readiness {
            lines.append(reason.title)
        } else if role == .browserAgent {
            if !ModelFavorites.hidesAppleIntelligence(ai) {
                lines.append(String(
                    localized: "The Agent needs an API key or a local server—Apple Intelligence only runs Summaries. Add one in Settings › Models.",
                    comment: "Browser agent not ready card: explains that the Agent needs an API key (or local server) and Apple Intelligence only runs Summaries"
                ))
            } else {
                lines.append(String(
                    localized: "The Agent needs an API key or a local server. Add one in Settings › Models.",
                    comment: "Browser agent not ready card: explains that the Agent needs an API key or a local server"
                ))
            }
        } else {
            lines.append(String(localized: "Pick a model or add its key in Settings › Models.", comment: "Model not ready card: how to fix it"))
        }
        let other = app.selection(for: role.other)
        if other != selection, app.settings.readiness(of: other, appleIntelligence: ai) == .ready {
            lines.append(String(
                localized: "\(role.other.title) still works with \(other.provider.displayName).",
                comment: "Model not ready card: the other role's model is fine. Placeholders: the role (Summaries or Agent) and a provider name."
            ))
        }
        self.detail = lines.joined(separator: " ")
    }
}

struct ProviderSetupCardBody: View, Equatable {
    let model: ProviderSetupModel
    let app: AppModel

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.model == rhs.model && ObjectIdentifier(lhs.app) == ObjectIdentifier(rhs.app)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(model.title)
                .font(.headline)
                .fixedSize(horizontal: false, vertical: true)
            Text(model.detail)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Button(action: perform) {
                Text(model.action.title)
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(DCActionButtonStyle(prominent: true))
            .accessibilityIdentifier("providerSetupButton")
            if !model.alternatives.isEmpty {
                Text("Or switch to one that’s ready", comment: "Model not ready card: heading above the ready favorite models")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary)
                ForEach(model.alternatives) { favorite in
                    Button {
                        app.activateFavorite(favorite, for: model.role)
                    } label: {
                        HStack(spacing: 8) {
                            Text(favorite.title)
                                .font(.subheadline)
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer(minLength: 8)
                            Text(ModelReadiness.ready.title)
                                .font(.caption.weight(.bold))
                                .foregroundStyle(DCTheme.success)
                        }
                        .padding(.horizontal, 14)
                        .frame(minHeight: DCTheme.controlHeight)
                        .background(DCTheme.surface, in: RoundedRectangle(cornerRadius: DCTheme.controlCornerRadius, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: DCTheme.controlCornerRadius, style: .continuous)
                                .stroke(DCTheme.border)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint(Text("Switches to this model", comment: "Accessibility hint of a ready model in the model not ready card"))
                    .accessibilityIdentifier("readyModel-\(favorite.id)")
                }
            }
            if model.action != .aiModels {
                Button("Models…") { app.requestedSettingsPage = .provider }
                    .font(.subheadline)
                    .frame(minHeight: DCTheme.controlHeight)
                    .accessibilityIdentifier("providerSetupSettings")
            }
        }
        .padding(16)
        .background(DCTheme.newRepliesBadgeBackground.opacity(0.6), in: RoundedRectangle(cornerRadius: DCTheme.cardCornerRadius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DCTheme.cardCornerRadius, style: .continuous)
                .stroke(DCTheme.warning.opacity(0.3))
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("providerSetupCard")
    }

    private func perform() {
        app.perform(model.action, for: model.role)
    }
}

// MARK: - Delayed spinner

/// When a spinner changes: it waits before it appears, and once there stays long enough to be read.
enum DelayedProgressRule {
    static let delay = Duration.milliseconds(300)
    static let minimum = Duration.milliseconds(500)

    /// How long until the spinner appears (while loading) or goes (after); nil when it stays as it is.
    /// `shownFor` is nil while no spinner shows.
    static func wait(isLoading: Bool, shownFor: Duration?, delay: Duration = delay) -> Duration? {
        guard let shownFor else { return isLoading ? delay : nil }
        return isLoading ? nil : max(.zero, minimum - shownFor)
    }
}

enum DelayedProgressPhase { case waiting, spinner, done }

/// Follows `isLoading` by `DelayedProgressRule`. It stays mounted when loading ends, so the content can keep
/// the spinner up for its minimum; while `waiting`, draw neither the spinner nor the result.
struct DelayedProgressView<Content: View>: View {
    let isLoading: Bool
    /// How long a load runs before its spinner appears.
    var delay = DelayedProgressRule.delay
    @ViewBuilder let content: (DelayedProgressPhase) -> Content
    @State private var shownAt: ContinuousClock.Instant?

    var body: some View {
        content(shownAt != nil ? .spinner : isLoading ? .waiting : .done)
            .task(id: isLoading) {
                let shownFor = shownAt.map { ContinuousClock.now - $0 }
                guard let wait = DelayedProgressRule.wait(isLoading: isLoading, shownFor: shownFor, delay: delay),
                      (try? await Task.sleep(for: wait)) != nil else { return }
                shownAt = isLoading ? .now : nil
            }
    }
}

// MARK: - Progress

/// Determinate bar that animates to its value, or a sliding indeterminate one.
///
/// Motion is computed from the clock (`TimelineView`), not started by
/// `onAppear`, so the bar moves whenever it is on screen — however and whenever
/// `value` changed (a job going from its fetch to the AI phase, a view
/// appearing mid-transition). While a job runs, a determinate bar carries a
/// sheen so a long step never looks frozen. With Reduce Motion the sweep and
/// sheen become a gentle pulse.
struct AssistantProgressBar: View {
    let value: Double?
    var tint: Color = DCTheme.summaryTint
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// Width of the indeterminate segment, as a fraction of the track.
    static let segment = 0.3
    /// Seconds for one sweep there and back.
    static let sweepPeriod: TimeInterval = 2.2
    static let sheenPeriod: TimeInterval = 2.2
    static let pulsePeriod: TimeInterval = 2.4

    /// Leading edge of the indeterminate segment (fraction of the track
    /// width) at `time`: glides back and forth between -0.1 and 0.8, so the
    /// segment is always mostly on the track (never an empty bar, no snap).
    static func sweepOffset(at time: TimeInterval, period: TimeInterval = sweepPeriod) -> Double {
        let wave = (1 - cos(time / period * 2 * .pi)) / 2
        return -0.1 + 0.9 * wave
    }

    /// 0…1 through the current sweep, eased at both ends.
    static func sweepPhase(at time: TimeInterval, period: TimeInterval) -> Double {
        let phase = (time / period).truncatingRemainder(dividingBy: 1)
        return (1 - cos(max(phase, 0) * .pi)) / 2
    }

    /// A slow breathing opacity between `low` and `high` (Reduce Motion).
    static func pulse(at time: TimeInterval, low: Double, high: Double) -> Double {
        let wave = (1 + sin(time / pulsePeriod * 2 * .pi)) / 2
        return low + (high - low) * wave
    }

    var body: some View {
        GeometryReader { proxy in
            let width = proxy.size.width
            ZStack(alignment: .leading) {
                Capsule().fill(tint.opacity(0.14))
                if let value {
                    determinate(value: value, width: width)
                        .transition(.opacity)
                } else {
                    indeterminate(width: width)
                        .transition(.opacity)
                }
            }
            .clipShape(Capsule())
            .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: value == nil)
        }
        .frame(height: 6)
        .accessibilityElement()
        .accessibilityLabel("Progress")
        .accessibilityValue(value.map { "\(Int(($0 * 100).rounded())) percent" } ?? "In progress")
    }

    private func determinate(value: Double, width: CGFloat) -> some View {
        let fill = max(8, width * min(max(value, 0), 1))
        return Capsule()
            .fill(tint)
            .frame(width: fill)
            .animation(DCMotion.respecting(reduceMotion), value: value)
    }

    private func indeterminate(width: CGFloat) -> some View {
        TimelineView(.animation(minimumInterval: 1 / 60)) { context in
            let time = context.date.timeIntervalSinceReferenceDate
            if reduceMotion {
                Capsule()
                    .fill(tint)
                    .opacity(Self.pulse(at: time, low: 0.25, high: 0.65))
            } else {
                Capsule()
                    .fill(tint)
                    .frame(width: width * Self.segment)
                    .offset(x: width * Self.sweepOffset(at: time))
            }
        }
        .frame(width: width, alignment: .leading)
    }
}

/// Observes `ProgressStore` for one running job so parent screens (`HistoryView`) do not redraw on every progress tick.
struct WorkProgressBar: View {
    let recordID: UUID?
    @ObservedObject var progress: ProgressStore
    var tint: Color = DCTheme.summaryTint

    var body: some View {
        AssistantProgressBar(value: recordID.flatMap { progress.value(for: $0) }, tint: tint)
    }
}

// MARK: - Forum rows & loading state

/// Subtle placeholder while the page has not been checked yet.
struct AssistantLoadingState: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 10) {
                bar(width: 90, height: 10)
                bar(width: 230, height: 18)
                bar(width: nil, height: 12)
                bar(width: 180, height: 12)
                bar(width: nil, height: 46).padding(.top, 6)
            }
            .dcCard()
            VStack(alignment: .leading, spacing: 10) {
                bar(width: 120, height: 14)
                bar(width: nil, height: 12)
                bar(width: nil, height: 12)
                bar(width: 200, height: 12)
            }
            .dcCard()
            Label("Loading page…", systemImage: "hourglass")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading page")
        .accessibilityIdentifier("assistantLoadingState")
    }

    private func bar(width: CGFloat?, height: CGFloat) -> some View {
        RoundedRectangle(cornerRadius: height / 2.4, style: .continuous)
            .fill(Color.primary.opacity(0.08))
            .frame(maxWidth: width ?? .infinity, alignment: .leading)
            .frame(height: height)
    }
}
