import SwiftUI
import UIKit

extension BrowserTabs {
    /// "7 tabs".
    static func countText(_ count: Int) -> String {
        String(localized: "\(count) tabs", comment: "Tab overview bar count of open tabs")
    }

    /// What the tabs without a group are called.
    static var ungroupedName: String {
        String(localized: "Tabs", comment: "Browser bar button opening the tab overview")
    }

    /// Whether an Agent run goes on in a tab of this group.
    func isAgentWorking(inGroup groupID: UUID?) -> Bool {
        tabs.contains { $0.groupID == groupID && runningTabIDs.contains($0.id) }
    }
}

extension AppModel {
    /// Closes every tab of the group and takes it away. The tabs go to Recently Closed (the newest 10) and their chats
    /// to History, like any closed tab. When the group is shown, the browser goes to Tabs.
    func deleteTabGroup(_ id: UUID) {
        guard tabs.group(id) != nil else { return }
        if tabs.currentGroupID == id, let front = tabs.frontTab(ofGroup: nil) { _ = tabs.switchToTab(id: front.id) }
        // Last to first, so the first tab is the newest one closed; the tab in front last, so none of the others loads
        // on the way. With nothing in Tabs, the Home tab that takes its place goes there.
        let closing = tabs.tabs(in: id).reversed().map(\.id)
        var voidsSend = false
        for tabID in closing.filter({ $0 != tabs.currentTabID }) + closing.filter({ $0 == tabs.currentTabID }) {
            if closeTabKeepingIt(id: tabID)?.voidsSend == true { voidsSend = true }
        }
        tabs.removeGroup(id)
        // Also takes away the Undo of a tab closed before: it would bring back another one.
        presentToast(TabClosedToastState(message: voidsSend
            ? String(localized: "Group deleted. Nothing was sent.", comment: "Toast after deleting a tab group while a card in one of its tabs asked to send something: the request is void")
            : String(localized: "Group deleted.", comment: "Toast after deleting a tab group and closing its tabs")))
    }

    func askForTabGroupName(_ naming: TabGroupNaming) {
        tabGroupNameAlert(naming).presentOverApp()
    }

    func saveTabGroup(_ naming: TabGroupNaming, name: String) {
        switch naming {
        case .new:
            if let group = tabs.addGroup(named: name) { tabs.showGroup(group.id) }
        case .fromTabs:
            tabs.addGroup(named: name, takingShownTabs: true)
        case .rename(let id):
            tabs.renameGroup(id, to: name)
        case .forTab(let id, let staysInFront):
            // The tab can have been closed while the name was typed.
            guard tabs.tab(id: id) != nil, let group = tabs.addGroup(named: name) else { return }
            moveTabFromUI(id: id, toGroup: group.id, staysInFront: staysInFront)
        }
    }
}

/// The middle of the tab overview's bar: the group shown and its number of tabs. Tapped, it is the menu of the groups.
/// Without groups it reads as a plain count.
struct TabGroupMenu: View {
    let app: AppModel
    @ObservedObject var tabs: BrowserTabs
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isDeleting = false

    private var shownGroup: TabGroup? { tabs.group(tabs.currentGroupID) }

    var body: some View {
        let count = BrowserTabs.countText(tabs.shownTabs.count)
        Menu {
            if !tabs.groups.isEmpty {
                Section {
                    row(nil, title: BrowserTabs.ungroupedName)
                    ForEach(tabs.groups) { row($0.id, title: $0.name) }
                }
            }
            Section { actions }
        } label: {
            HStack(spacing: 5) {
                VStack(spacing: 0) {
                    if let group = shownGroup {
                        Text(verbatim: group.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(DCTheme.ink)
                            .truncationMode(.tail)
                    }
                    Text(verbatim: count)
                        .font(shownGroup == nil ? .subheadline.weight(.semibold).monospacedDigit() : .caption2.monospacedDigit())
                        .foregroundStyle(shownGroup == nil ? DCTheme.ink : DCTheme.inkMuted)
                }
                .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(DCTheme.inkMuted)
            }
            .frame(minWidth: DCTheme.controlHeight, minHeight: DCTheme.controlHeight)
            .contentShape(Rectangle())
        }
        .menuOrder(.fixed)
        .accessibilityLabel(Text(verbatim: [shownGroup?.name, count].compactMap { $0 }.joined(separator: ", ")))
        .accessibilityShowsLargeContentViewer {
            Label { Text(verbatim: [shownGroup?.name, count].compactMap { $0 }.joined(separator: ", ")) } icon: { Image(systemName: "square.on.square") }
        }
        .accessibilityIdentifier("tabOverviewCount")
        .confirmationDialog(
            deleteQuestion, isPresented: $isDeleting, titleVisibility: .visible, presenting: shownGroup
        ) { group in
            Button(role: .destructive) {
                DCHaptics.tap()
                withAnimation(DCMotion.respecting(reduceMotion, DCMotion.standard)) { app.deleteTabGroup(group.id) }
            } label: {
                Text("Delete Group", comment: "Tab overview menu and its question: close the group's tabs and take the group away")
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("This closes its \(tabs.shownTabs.count) tabs. You can reopen the newest ones from Recently Closed.", comment: "Tab overview: under the question before a tab group is deleted")
        }
    }

    private func row(_ id: UUID?, title: String) -> some View {
        let count = tabs.tabs(in: id).count
        // An empty group opens a Home tab, and at the limit there is no room for one.
        let canShow = count > 0 || tabs.canOpenTab
        let subtitle = canShow
            ? [BrowserTabs.countText(count), tabs.isAgentWorking(inGroup: id) ? Self.workingText : nil].compactMap { $0 }.joined(separator: " · ")
            : BrowserTabs.personTabLimitMessage
        return Toggle(isOn: Binding(get: { tabs.currentGroupID == id }, set: { _ in
            DCHaptics.selection()
            withAnimation(DCMotion.respecting(reduceMotion, DCMotion.standard)) { _ = tabs.showGroup(id) }
        })) {
            Text(verbatim: title)
            Text(verbatim: subtitle)
        }
        .disabled(!canShow)
    }

    private static var workingText: String {
        String(localized: "Agent working", comment: "VoiceOver segment and badge on a tab card while its Agent is working")
    }

    @ViewBuilder
    private var actions: some View {
        let shown = tabs.shownTabs.count
        Button { ask(.new) } label: {
            Label { Text("New Group", comment: "Tab overview menu: make an empty tab group") } icon: { Image(systemName: "plus.square.on.square") }
        }
        .disabled(!tabs.canAddGroup || !tabs.canOpenTab)
        if let group = shownGroup {
            Button { ask(.rename(group.id)) } label: {
                Label { Text("Rename Group", comment: "Tab overview menu, and the title of the alert it opens") } icon: { Image(systemName: "pencil") }
            }
            Button(role: .destructive) {
                DCHaptics.tap()
                isDeleting = true
            } label: {
                Label { Text("Delete Group", comment: "Tab overview menu and its question: close the group's tabs and take the group away") } icon: { Image(systemName: "trash") }
            }
        } else {
            Button { ask(.fromTabs) } label: {
                Label { Text("New Group from \(shown) Tabs", comment: "Tab overview menu: make a tab group of all tabs without a group") } icon: { Image(systemName: "square.stack") }
            }
            .disabled(!tabs.canAddGroup)
        }
    }

    private var deleteQuestion: Text {
        Text("Delete “\(shownGroup?.name ?? "")”?", comment: "Tab overview: question before a tab group is deleted; its name")
    }

    private func ask(_ naming: TabGroupNaming) {
        DCHaptics.tap()
        app.askForTabGroupName(naming)
    }
}

/// What a name is asked for.
enum TabGroupNaming: Equatable {
    case new, fromTabs, rename(UUID)
    /// A new group for one tab, which moves there.
    case forTab(String, staysInFront: Bool)
}

extension AppModel {
    /// The system alert that asks for a group's name; Save is off while there is none.
    func tabGroupNameAlert(_ naming: TabGroupNaming) -> UIAlertController {
        let title: String
        var name = ""
        if case .rename(let id) = naming {
            title = String(localized: "Rename Group", comment: "Tab overview menu, and the title of the alert it opens")
            name = tabs.group(id)?.name ?? ""
        } else {
            title = String(localized: "New Group", comment: "Tab overview menu: make an empty tab group")
        }
        let alert = UIAlertController(title: title, message: nil, preferredStyle: .alert)
        let save = UIAlertAction(title: String(localized: "Save"), style: .default) { [weak self, weak alert] _ in
            guard let self, let name = alert?.textFields?.first?.text else { return }
            withAnimation(DCMotion.respecting(UIAccessibility.isReduceMotionEnabled, DCMotion.standard)) { self.saveTabGroup(naming, name: name) }
        }
        save.isEnabled = !name.isEmpty
        alert.addTextField { field in
            field.text = name
            field.placeholder = String(localized: "Name", comment: "Tab group alert: placeholder of the name field")
            field.autocapitalizationType = .sentences
            field.clearButtonMode = .whileEditing
            field.addAction(UIAction { [weak field, weak save] _ in
                save?.isEnabled = !TabGroup.cleanName(field?.text ?? "").isEmpty
            }, for: .editingChanged)
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(save)
        return alert
    }
}

private extension UIAlertController {
    /// It is asked for from a menu, which is still closing: a SwiftUI alert was then sometimes dropped without a word
    /// (iPad). This waits until nothing else is leaving the screen, and looks whether the alert was taken.
    func presentOverApp(tries: Int = 40) {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        var presenter = (scenes.first { $0.activationState == .foregroundActive } ?? scenes.first)?.keyWindow?.rootViewController
        while let next = presenter?.presentedViewController, !next.isBeingDismissed { presenter = next }
        guard presenter !== self else { return }
        if let presenter, presenter.presentedViewController == nil { presenter.present(self, animated: true) }
        guard presentingViewController == nil, tries > 0 else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { self.presentOverApp(tries: tries - 1) }
    }
}
