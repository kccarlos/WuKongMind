import SwiftUI

/// The "+" inside the composer's box. It opens the list of tabs; other kinds of input can join it later.
struct ComposerAddButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "plus")
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(DCTheme.inkMuted)
                .frame(width: 36, height: DCTheme.controlHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityLabel(Text("Add tabs", comment: "VoiceOver: the plus button in the composer, which puts open tabs into the question"))
        .accessibilityShowsLargeContentViewer {
            Label { Text("Add tabs", comment: "VoiceOver: the plus button in the composer, which puts open tabs into the question") } icon: { Image(systemName: "plus") }
        }
        .accessibilityIdentifier("composerAdd")
    }
}

/// The picked tabs over the composer, until they are sent or removed.
struct PickedTabChips: View {
    let app: AppModel
    @ObservedObject var tabs: BrowserTabs
    @ObservedObject var picks: TabPicks
    /// A run goes: a question with tabs waits for its end.
    let isWaiting: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: DCTheme.space1) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: DCTheme.space2) {
                    ForEach(picks.ids.compactMap { tabs.tab(id: $0) }) { tab in
                        PickedTabChip(app: app, tab: tab, browser: tab.browser) { picks.remove(tab.id) }
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            if isWaiting {
                Text("The Agent is busy. Send this when it has finished.", comment: "Under a quoted passage while the Agent works on something else")
                    .font(.caption)
                    .foregroundStyle(DCTheme.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("pickedTabsWaiting")
            }
        }
        // The box and the keyboard need the room at the largest sizes.
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("pickedTabs")
    }
}

private struct PickedTabChip: View {
    let app: AppModel
    let tab: BrowserTab
    /// The title comes from here.
    @ObservedObject var browser: ForumBrowserModel
    let onRemove: () -> Void

    var body: some View {
        HStack(spacing: DCTheme.space1) {
            TabSiteIcon(app: app, tab: tab, size: 16)
            Text(verbatim: PickedTabs.shortTitle(tab.title))
                .font(.footnote)
                .foregroundStyle(DCTheme.ink)
                .lineLimit(1)
            Image(systemName: "xmark")
                .font(.caption2.weight(.bold))
                .foregroundStyle(DCTheme.inkMuted)
        }
        .padding(.horizontal, DCTheme.space2)
        .padding(.vertical, DCTheme.space1)
        .background(DCTheme.surface, in: Capsule())
        .overlay(Capsule().strokeBorder(DCTheme.hairline, lineWidth: DCTheme.hairlineWidth))
        .frame(minHeight: DCTheme.controlHeight)
        .contentShape(Rectangle())
        .onTapGesture(perform: onRemove)
        .hoverEffect(.highlight)
        .accessibilityElement()
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel(Text("Remove \(tab.title) from the question", comment: "VoiceOver: a picked tab over the composer; a tap takes it out"))
        .accessibilityAction(.default, onRemove)
        .accessibilityIdentifier("pickedTab-\(tab.id)")
    }
}

/// The open tabs with a page, to tick for one question. A tick counts at once; closing the sheet any way keeps it.
struct TabPickerSheet: View {
    let app: AppModel
    @ObservedObject var tabs: BrowserTabs
    @ObservedObject var picks: TabPicks
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let others = app.pickableTabs
        NavigationStack {
            List {
                if AppModel.isPickable(tabs.currentTab) {
                    Section {
                        TabPickerRow(app: app, tab: tabs.currentTab, isPicked: true)
                            .accessibilityElement(children: .combine)
                            .accessibilityAddTraits(.isSelected)
                            .accessibilityIdentifier("tabPickerCurrent")
                    } header: {
                        Text("This tab", comment: "Header in the list of tabs for a question: the tab in front, which is always part of it")
                    }
                }
                Section {
                    ForEach(others) { tab in
                        let isPicked = picks.ids.contains(tab.id)
                        Button {
                            DCHaptics.selection()
                            picks.toggle(tab.id)
                        } label: {
                            TabPickerRow(app: app, tab: tab, isPicked: isPicked)
                        }
                        .buttonStyle(.plain)
                        .disabled(!isPicked && picks.isFull)
                        .accessibilityElement(children: .combine)
                        .accessibilityAddTraits(isPicked ? [.isButton, .isSelected] : .isButton)
                        .accessibilityIdentifier("tabPicker-\(tab.id)")
                    }
                } header: {
                    if !others.isEmpty { Text("Other tabs", comment: "Header in the list of tabs for a question") }
                } footer: {
                    if others.isEmpty {
                        Text("No other pages are open.", comment: "In the list of tabs for a question when there is nothing to add")
                            .accessibilityIdentifier("tabPickerEmpty")
                    } else {
                        Text("You can add up to \(TabPicks.limit) tabs. The Agent reads them after you send your question.", comment: "Under the list of tabs for a question")
                            .accessibilityIdentifier("tabPickerLimit")
                    }
                }
            }
            .navigationTitle(Text("Ask About Tabs", comment: "Title of the list of open tabs to put into one question"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: { Text("Done") }
                        .fontWeight(.semibold)
                        .keyboardShortcut(.cancelAction)
                        .accessibilityIdentifier("tabPickerDone")
                }
            }
        }
        // Half a screen shows hardly one row at the largest sizes.
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

private struct TabPickerRow: View {
    let app: AppModel
    let tab: BrowserTab
    /// The title comes from here, also while the page still loads.
    @ObservedObject var browser: ForumBrowserModel
    let isPicked: Bool

    init(app: AppModel, tab: BrowserTab, isPicked: Bool) {
        self.app = app
        self.tab = tab
        browser = tab.browser
        self.isPicked = isPicked
    }

    var body: some View {
        HStack(spacing: DCTheme.space3) {
            TabSiteIcon(app: app, tab: tab, size: 28)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: tab.title)
                    .font(.body)
                    .foregroundStyle(DCTheme.ink)
                    .lineLimit(2)
                Text(verbatim: BrowserAddress.host(tab.url))
                    .font(.footnote)
                    .foregroundStyle(DCTheme.inkMuted)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
            Image(systemName: isPicked ? "checkmark.circle.fill" : "circle")
                .font(.title3)
                .foregroundStyle(isPicked ? DCTheme.goldInk : DCTheme.inkFaint)
                .accessibilityHidden(true)
        }
        .contentShape(Rectangle())
    }
}

/// The site's icon of a tab with a page.
struct TabSiteIcon: View {
    let app: AppModel
    let tab: BrowserTab
    let size: CGFloat

    var body: some View {
        if let siteURL = tab.browser.pageContext.siteURL, let forum = app.forum(for: siteURL) {
            ForumIcon(forum: forum, size: size)
        } else {
            let host = BrowserAddress.host(tab.url)
            let origin = tab.url.flatMap { AppModel.origin(ofPage: $0.absoluteString) } ?? host
            ForumIcon(siteURL: origin.isEmpty ? tab.id : origin, name: host.isEmpty ? tab.title : host, size: size)
        }
    }
}
