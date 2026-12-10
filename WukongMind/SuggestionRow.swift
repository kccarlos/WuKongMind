import SwiftUI

// MARK: - Suggestion row (One panel 2b)
//
// `design-system/components/SuggestionRow`: full questions above the composer.
// A tap sends the question; one ending in "…" fills the box instead. A
// suggestion that does not apply is absent (no disabled state). Selection and
// routing are pure (`PageSuggestions`) so unit tests need no engines. A tapped
// suggestion sends exactly what typing the same text sends (One loop 9).

/// What the panel's page is, for picking suggestions.
enum SuggestionPageKind: Equatable {
    case forumThread
    case forumList
    case ordinaryPage
    /// A thread page of a site with a learned `read_topic`. `search`: `search_forum` is learned too.
    case learnedThread(search: Bool)
    /// A list page of a site with a learned `list_latest`.
    case learnedList(search: Bool)
    /// An unknown site whose page passes the fixed "looks like a thread" check.
    case unknownThread
}

/// One built-in suggestion. The raw value is its stable identifier.
enum PageSuggestion: String, CaseIterable, Identifiable {
    case summarizeThread
    case readAloud
    case searchForum
    case followReplies
    case worthReadingToday
    case summarizePage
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
        case .summarizeThread: String(localized: "Summarize this page", comment: "Suggestion above the Agent composer on a discussion page")
        case .readAloud: String(localized: "Read it to me", comment: "Suggestion above the Agent composer: reads the page or summary aloud")
        case .searchForum: String(localized: "Search this site…", comment: "Suggestion above the Agent composer on a site: fills the box to finish the search")
        case .followReplies: String(localized: "Follow this discussion", comment: "Suggestion above the Agent composer on a discussion page: follows it")
        case .worthReadingToday: String(localized: "What's new on this site", comment: "Suggestion above the Agent composer on a site's listing page")
        case .summarizePage: String(localized: "Summarize this page", comment: "Suggestion above the Agent composer on an ordinary web page")
        case .makeDark: String(localized: "Make it dark", comment: "Suggestion above the Agent composer on an ordinary web page")
        case .removeDistractions: String(localized: "Remove distractions", comment: "Suggestion above the Agent composer on an ordinary web page")
        case .pageBroken: String(localized: "This page looks broken", comment: "Suggestion above the Agent composer when active scripts run on the current page")
        case .tryReadable: AppModel.firstRunSuggestions[0]
        case .tryHideClutter: AppModel.firstRunSuggestions[1]
        }
    }

    /// The box text a "…" suggestion leaves: its sentence start plus a space.
    var composerText: String {
        String(text.dropLast()).trimmingCharacters(in: .whitespaces) + " "
    }

    var fillsComposer: Bool { text.hasSuffix("…") }

    var systemImage: String? {
        switch self {
        case .summarizeThread: "text.alignleft"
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
    /// The page kind for the panel's state. Built-in forums (a recognized
    /// site) are `.topic` / `.forumHome`; everything else is an ordinary page.
    /// nil: no page open, or one still loading (its kind isn't known yet), so no row.
    ///
    /// `learned` is what the site's saved reading state says of this page
    /// (`SiteToolState.learnedSuggestionKind`); `looksLikeThread` is the probe's
    /// fixed check. Both only apply to a page no built-in forum recognizes.
    static func pageKind(
        state: PageContext.State,
        hasPage: Bool,
        learned: SuggestionPageKind? = nil,
        looksLikeThread: Bool = false
    ) -> SuggestionPageKind? {
        switch state {
        case .topic: .forumThread
        case .forumHome: .forumList
        case .notForum, .maybe:
            if !hasPage { nil } else if let learned { learned } else if looksLikeThread { .unknownThread } else { .ordinaryPage }
        case .loading: nil
        }
    }

    /// The suggestions for a page, in order. "Summarize" is absent while a
    /// summary is being written, "Notify me" once the thread is followed.
    /// When the current page has active scripts, "This page looks broken" sits
    /// last in the row, or first only when the current page's scripts have
    /// recorded errors.
    static func suggestions(
        for kind: SuggestionPageKind?,
        isFollowing: Bool = false,
        isSummarizing: Bool = false,
        hasActiveScripts: Bool = false,
        hasScriptErrors: Bool = false
    ) -> [PageSuggestion] {
        let base: [PageSuggestion] = switch kind {
        case .forumThread:
            (isSummarizing ? [] : [.summarizeThread]) + [.readAloud, .searchForum] + (isFollowing ? [] : [.followReplies])
        case .forumList:
            [.worthReadingToday, .searchForum]
        case .ordinaryPage:
            [.summarizePage, .readAloud, .makeDark, .removeDistractions]
        case .learnedThread(let search):
            (isSummarizing ? [] : [.summarizeThread]) + [.readAloud] + (search ? [.searchForum] : [])
        case .learnedList(let search):
            [.worthReadingToday] + (search ? [.searchForum] : [])
        case .unknownThread:
            (isSummarizing ? [] : [.summarizeThread]) + [.readAloud, .makeDark]
        case nil:
            []
        }
        guard kind != nil, hasActiveScripts else { return base }
        return hasScriptErrors ? [.pageBroken] + base : base + [.pageBroken]
    }

    /// A "…" suggestion fills the box; every other one sends its text.
    static func route(for suggestion: PageSuggestion) -> SuggestionRoute {
        suggestion.fillsComposer ? .fill : .agent
    }
}

/// A chip of the row: what the Agent offered next, then the page's suggestions.
enum RowSuggestion: Hashable {
    case next(String)
    case page(PageSuggestion)

    var text: String {
        switch self {
        case .next(let text): text
        case .page(let suggestion): suggestion.text
        }
    }

    var systemImage: String? {
        switch self {
        case .next: "arrow.turn.down.right"
        case .page(let suggestion): suggestion.systemImage
        }
    }

    var accessibilityIdentifier: String {
        switch self {
        case .next: "suggestionNext"
        case .page(let suggestion): suggestion.accessibilityIdentifier
        }
    }

    /// A page suggestion that says the same as a next step is left out.
    static func row(nextSteps: [String], page: [PageSuggestion]) -> [RowSuggestion] {
        nextSteps.map(Self.next) + page.filter { !nextSteps.contains($0.text) }.map(Self.page)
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
                ForEach(suggestions, id: \.self) { suggestion in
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
