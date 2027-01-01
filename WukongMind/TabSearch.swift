import SwiftUI

/// Matches what a person types against a tab's title and address. Everything stays on the device.
enum TabSearch {
    /// The typed words; an address is taken without its scheme and "www.".
    static func words(_ query: String) -> [String] {
        query.split(whereSeparator: \.isWhitespace).map { bare(String($0)) }.filter { !$0.isEmpty }
    }

    /// Every word is in the title or the address. `atWordStart`: only where a word begins, so one typed letter does
    /// not find every page; Chinese has no spaces, so there any place counts.
    static func matches(title: String, url: URL?, words: [String], atWordStart: Bool = false) -> Bool {
        let address = url.map(address) ?? ""
        return !words.isEmpty && words.allSatisfy {
            contains($0, in: title, atWordStart: atWordStart) || contains($0, in: address, atWordStart: atWordStart)
        }
    }

    private static func address(_ url: URL) -> String {
        let text = bare(url.absoluteString)
        return text.removingPercentEncoding ?? text
    }

    private static func bare(_ text: String) -> String {
        var rest = text[...]
        for prefix in ["https://", "http://", "www."] where rest.lowercased().hasPrefix(prefix) {
            rest = rest.dropFirst(prefix.count)
        }
        return String(rest)
    }

    private static func contains(_ word: String, in text: String, atWordStart: Bool) -> Bool {
        let anywhere = !atWordStart || (word.unicodeScalars.first?.value ?? 0) >= 0x2E80
        var start = text.startIndex
        while let found = text.range(of: word, options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], range: start..<text.endIndex) {
            guard !found.isEmpty else { return false } // a word of marks alone, which the comparison ignores
            if anywhere || found.lowerBound == text.startIndex { return true }
            let before = text[text.index(before: found.lowerBound)]
            if !before.isLetter, !before.isNumber { return true }
            start = text.index(after: found.lowerBound)
        }
        return false
    }
}

/// An open tab that matches the address bar's draft: its row goes to that tab instead of loading the page again.
struct OpenTabSuggestion: Equatable {
    let id: String
    let title: String
    let url: String
    let host: String
    /// Its group, when that is not the one shown.
    var groupName: String?

    /// Its site, and its group.
    var place: String { [host, groupName].compactMap { $0 }.joined(separator: " · ") }
}

extension AppModel {
    /// Open tabs for the address bar's list: pages only, never the tab in front.
    func openTabSuggestions(for draft: String) -> [OpenTabSuggestion] {
        guard tabs.tabs.count > 1, !AddressInput.isLong(draft) else { return [] }
        let words = TabSearch.words(draft)
        guard !words.isEmpty else { return [] }
        var found: [OpenTabSuggestion] = []
        for tab in tabs.tabs where tab.id != tabs.currentTabID && found.count < AddressSuggestionsBuilder.tabLimit {
            guard let url = tab.url else { continue }
            let title = tab.title
            guard TabSearch.matches(title: title, url: url, words: words, atWordStart: true) else { continue }
            found.append(OpenTabSuggestion(id: tab.id, title: title, url: url.absoluteString, host: BrowserAddress.host(url), groupName: otherGroupName(of: tab.groupID)))
        }
        return found
    }

    func recentlyClosedRow(_ entry: ClosedBrowserTabSnapshot) -> RecentlyClosedRow {
        RecentlyClosedRow(entry, groupName: otherGroupName(of: entry.savedTab.groupID))
    }

    /// The closed tabs a search in the tab overview finds, newest first.
    func recentlyClosedRows(matching words: [String]) -> [RecentlyClosedRow] {
        reopenableClosedTabs
            .map { (row: recentlyClosedRow($0), url: $0.savedTab.url) }
            .filter { TabSearch.matches(title: $0.row.title, url: $0.url, words: words) }
            .map(\.row)
    }

    /// A closed tab chosen in the search: unlike the Recently Closed menu, which stays in the overview, it is shown.
    func openClosedTabFromSearch(id: String, reduceMotion: Bool) {
        guard let tab = reopenClosedTabFromUI(id: id) else { return }
        selectTabFromOverview(id: tab.id, reduceMotion: reduceMotion)
    }
}

/// The tab overview's bar while a person searches: the field and Cancel, in the place of the bar's buttons.
struct TabSearchField: View {
    @Binding var text: String
    let onCancel: () -> Void
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(DCTheme.inkMuted)
                .padding(.leading, 12)
                .accessibilityHidden(true)
            TextField(text: $text, prompt: Text("Search tabs", comment: "Tab overview: button that starts a search, and the search field's placeholder").foregroundStyle(DCTheme.inkMuted)) {
                Text("Search tabs", comment: "Tab overview: button that starts a search, and the search field's placeholder")
            }
            .textFieldStyle(.plain)
            .foregroundStyle(DCTheme.ink)
            .submitLabel(.search)
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
            .focused($focused)
            .frame(minHeight: DCTheme.controlHeight)
            .accessibilityIdentifier("tabSearchField")
            if !text.isEmpty {
                Button { text = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(DCTheme.inkMuted)
                        .frame(width: 32, height: DCTheme.controlHeight)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
                .accessibilityIdentifier("tabSearchClear")
            }
            Button(action: onCancel) {
                Text("Cancel")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(DCTheme.goldInk)
                    .padding(.horizontal, 12)
                    .frame(minHeight: DCTheme.controlHeight)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .keyboardShortcut(.cancelAction)
            .accessibilityIdentifier("tabSearchCancel")
        }
        .onAppear { focused = true }
    }
}

/// Under the cards of a search: the closed tabs that match, or that nothing does.
struct TabSearchClosedResults: View {
    let query: String
    let rows: [RecentlyClosedRow]
    let hasOpenMatches: Bool
    let canOpenTab: Bool
    let onOpen: (String) -> Void

    var body: some View {
        if !rows.isEmpty {
            VStack(alignment: .leading, spacing: DCTheme.spacingS) {
                Text("Recently Closed", comment: "Tabs menu submenu and tab overview button for reopening recently closed tabs")
                    .font(.headline)
                    .foregroundStyle(DCTheme.ink)
                    .accessibilityAddTraits(.isHeader)
                VStack(spacing: 0) {
                    ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                        if index > 0 { Divider().padding(.leading, 48) }
                        button(row)
                    }
                }
                .background(DCTheme.surface, in: RoundedRectangle(cornerRadius: DCTheme.cardCornerRadius, style: .continuous))
            }
            .frame(maxWidth: 760, alignment: .leading)
        } else if !hasOpenMatches {
            ContentUnavailableView {
                Label {
                    Text("No tabs found", comment: "Tab overview search: no open or recently closed tab matches")
                } icon: {
                    Image(systemName: "magnifyingglass")
                }
            } description: {
                Text("No open or recently closed tab matches “\(query)”.", comment: "Tab overview search without a match; the argument is what was typed")
            }
            .frame(maxWidth: .infinity)
            .accessibilityIdentifier("tabSearchNoMatch")
        }
    }

    private func button(_ row: RecentlyClosedRow) -> some View {
        Button {
            DCHaptics.tap()
            onOpen(row.id)
        } label: {
            HStack(spacing: DCTheme.spacingM) {
                Image(systemName: "clock.arrow.circlepath")
                    .foregroundStyle(DCTheme.inkMuted)
                    .frame(width: 24, height: 24)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: row.title)
                        .font(.body)
                        .foregroundStyle(canOpenTab ? DCTheme.ink : DCTheme.inkFaint)
                        .lineLimit(2)
                    if let subtitle = canOpenTab ? row.subtitle : BrowserTabs.personTabLimitMessage {
                        Text(verbatim: subtitle)
                            .font(.footnote)
                            .foregroundStyle(DCTheme.inkMuted)
                            .lineLimit(2)
                    }
                }
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, DCTheme.spacingM)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!canOpenTab)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("tabSearchClosedRow-\(row.id)")
    }
}
