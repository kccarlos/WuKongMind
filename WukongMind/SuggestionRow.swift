import SwiftUI

// MARK: - Suggestion row (One panel 2b)
//
// `design-system/components/SuggestionRow`: full questions above the composer.
// A tap sends the question; one ending in "…" fills the box instead. A
// suggestion that does not apply is absent (no disabled state). Selection and
// routing are pure (`PageSuggestions`) so unit tests need no engines. A tapped
// suggestion sends exactly what typing the same text sends (One loop 9).

/// One built-in suggestion. The raw value is its stable identifier.
enum PageSuggestion: String, CaseIterable, Identifiable {
    case summarize
    case readAloud
    case followReplies
    case searchForum
    case makeDark
    case removeDistractions
    case pageBroken
    /// First-run step 3 (`AppModel.firstRunSuggestions`).
    case tryReadable
    case tryHideClutter

    var id: String { rawValue }

    var accessibilityIdentifier: String {
        switch self {
        case .pageBroken: "suggestionPageBroken"
        default: "suggestion-\(rawValue)"
        }
    }

    /// Exactly what gets sent (or, for `fillsComposer`, put in the box).
    var text: String {
        switch self {
        case .summarize: String(localized: "Summarize this page", comment: "Suggestion above the Agent composer on a web page")
        case .readAloud: String(localized: "Read it to me", comment: "Suggestion above the Agent composer: reads the page or summary aloud")
        case .searchForum: String(localized: "Search this site…", comment: "Suggestion above the Agent composer on a site: fills the box to finish the search")
        case .followReplies: String(localized: "Follow this discussion", comment: "Suggestion above the Agent composer on a web page: follows the discussion")
        case .makeDark: String(localized: "Make it dark", comment: "Suggestion above the Agent composer on a web page")
        case .removeDistractions: String(localized: "Remove distractions", comment: "Suggestion above the Agent composer on a web page")
        case .pageBroken: String(localized: "This page looks broken", comment: "Suggestion above the Agent composer when active scripts run on the current page")
        case .tryReadable: AppModel.firstRunSuggestions[0]
        case .tryHideClutter: AppModel.firstRunSuggestions[1]
        }
    }

    var composerText: String { SuggestionList.composerText(text) }

    var fillsComposer: Bool { SuggestionList.fills(text) }

    var systemImage: String? {
        switch self {
        case .summarize: "text.alignleft"
        case .readAloud: "headphones"
        case .searchForum: "magnifyingglass"
        case .followReplies: "bell"
        default: nil
        }
    }
}

/// What a tap does. Every suggestion goes to the Agent, the same as typing it.
enum SuggestionRoute: Equatable {
    /// Send the suggestion's text to the Agent.
    case agent
    /// "Search this forum…": put its start in the box; Send goes to the Agent.
    case fill
}

enum PageSuggestions {
    /// The suggestions, in order: the same on every http(s) page, and on a
    /// topic without a page URL. None while the page loads. "Summarize" is
    /// absent while a summary is being written, "Follow" once the thread is
    /// followed. When the current page has active scripts, "This page looks
    /// broken" sits last in the row, or first only when the current page's
    /// scripts have recorded errors.
    static func suggestions(
        state: PageContext.State,
        pageURL: URL?,
        hasCurrentTopic: Bool = false,
        isFollowing: Bool = false,
        isSummarizing: Bool = false,
        hasActiveScripts: Bool = false,
        hasScriptErrors: Bool = false
    ) -> [PageSuggestion] {
        let isWebPage = pageURL.map { ["http", "https"].contains($0.scheme?.lowercased()) } ?? hasCurrentTopic
        guard state != .loading, isWebPage else { return [] }
        let base: [PageSuggestion] = (isSummarizing ? [] : [.summarize]) + [.readAloud]
            + (isFollowing ? [] : [.followReplies]) + [.searchForum, .makeDark, .removeDistractions]
        guard hasActiveScripts else { return base }
        return hasScriptErrors ? [.pageBroken] + base : base + [.pageBroken]
    }

    /// The page's chips: the person's list, in their order. A built-in, edited
    /// or not, shows only while `available`; "This page looks broken" is not in
    /// the list and keeps its place.
    static func chips(list: [SuggestionEntry]?, available: [PageSuggestion]) -> [RowSuggestion] {
        guard !available.isEmpty else { return [] }
        var chips: [RowSuggestion] = SuggestionList.shown(list).compactMap { entry in
            let builtIn = SuggestionList.builtIns.first { $0.rawValue == entry.id }
            if let builtIn, !available.contains(builtIn) { return nil }
            if let text = entry.text { return .custom(id: entry.id, text: text) }
            return builtIn.map(RowSuggestion.page)
        }
        if available.contains(.pageBroken) {
            chips.insert(.page(.pageBroken), at: available.first == .pageBroken ? 0 : chips.count)
        }
        return chips
    }

    /// A "…" suggestion fills the box; every other one sends its text.
    static func route(forText text: String) -> SuggestionRoute {
        SuggestionList.fills(text) ? .fill : .agent
    }
}

/// A chip of the row: what the Agent offered next, then the page's suggestions.
enum RowSuggestion: Hashable {
    case next(String)
    case page(PageSuggestion)
    /// A suggestion with the person's own text.
    case custom(id: String, text: String)

    var id: String {
        switch self {
        case .next(let text): "next-\(text)"
        case .page(let suggestion): suggestion.id
        case .custom(let id, _): id
        }
    }

    var text: String {
        switch self {
        case .next(let text), .custom(_, let text): text
        case .page(let suggestion): suggestion.text
        }
    }

    var systemImage: String? {
        switch self {
        case .next: "arrow.turn.down.right"
        case .page(let suggestion): suggestion.systemImage
        case .custom: nil
        }
    }

    var accessibilityIdentifier: String {
        switch self {
        case .next: "suggestionNext"
        case .page(let suggestion): suggestion.accessibilityIdentifier
        case .custom(let id, _): "suggestion-\(id)"
        }
    }

    /// A page suggestion that says the same as a next step is left out.
    static func row(nextSteps: [String], page: [RowSuggestion]) -> [RowSuggestion] {
        nextSteps.map(Self.next) + page.filter { !nextSteps.contains($0.text) }
    }
}

/// The row of suggestion chips: outlined, `radius-md`, at most about four
/// visible, more scroll sideways. The tapped chip flies down into the box
/// (≤ 250 ms; a fade under Reduce Motion) before it runs.
struct SuggestionRowView: View {
    let suggestions: [RowSuggestion]
    let onTap: (RowSuggestion) -> Void
    @State private var flying: RowSuggestion?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static let flightDuration = 0.22

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: DCTheme.space2) {
                ForEach(suggestions, id: \.id) { suggestion in
                    chip(suggestion)
                }
            }
            .padding(.vertical, 1)
        }
        .scrollClipDisabled()
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Suggestions", comment: "Accessibility label of the suggestion row above the Agent composer"))
        .accessibilityIdentifier("suggestionRow")
    }

    private func chip(_ suggestion: RowSuggestion) -> some View {
        let isFlying = flying == suggestion
        return Button {
            guard flying == nil else { return }
            DCHaptics.tap()
            withAnimation(.easeIn(duration: Self.flightDuration)) { flying = suggestion }
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(Self.flightDuration))
                onTap(suggestion)
                flying = nil
            }
        } label: {
            HStack(spacing: 6) {
                if let symbol = suggestion.systemImage {
                    Image(systemName: symbol)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(DCTheme.goldInk)
                        .accessibilityHidden(true)
                }
                Text(verbatim: suggestion.text)
                    .font(.subheadline)
                    .foregroundStyle(DCTheme.ink)
                    .lineLimit(1)
                    .fixedSize()
            }
            .padding(.horizontal, DCTheme.space3)
            .frame(minHeight: 36)
            .background(DCTheme.surface, in: RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous)
                    .strokeBorder(DCTheme.borderStrong, lineWidth: 1)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .offset(y: isFlying && !reduceMotion ? 44 : 0)
        .opacity(isFlying ? 0 : 1)
        .accessibilityIdentifier(suggestion.accessibilityIdentifier)
    }
}
