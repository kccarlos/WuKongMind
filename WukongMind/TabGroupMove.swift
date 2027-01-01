import SwiftUI
import UIKit

extension AppModel {
    /// The name of a tab's group where only some tabs are of the group shown (a search, Recently Closed): nil for that one.
    func otherGroupName(of groupID: UUID?) -> String? {
        guard groupID != tabs.currentGroupID else { return nil }
        // A closed tab whose group is gone opens in the group shown.
        return groupID == nil ? BrowserTabs.ungroupedName : tabs.group(groupID)?.name
    }

    /// The groups a tab can move to, Tabs (nil) first.
    func moveTargets(forTabID id: String) -> [(id: UUID?, name: String)] {
        guard let tab = tabs.tab(id: id) else { return [] }
        let all = [(id: UUID?.none, name: BrowserTabs.ungroupedName)] + tabs.groups.map { (id: UUID?.some($0.id), name: $0.name) }
        return all.filter { $0.id != tab.groupID }
    }

    /// Moves a tab as the person asked and says where it went. `staysInFront`: see `BrowserTabs.moveTab(id:toGroup:)`.
    func moveTabFromUI(id: String, toGroup groupID: UUID?, staysInFront: Bool) {
        guard tabs.moveTab(id: id, toGroup: groupID, staysInFront: staysInFront) else { return }
        let name = tabs.group(groupID)?.name ?? BrowserTabs.ungroupedName
        presentToast(TabClosedToastState(
            message: String(localized: "Moved to “\(name)”.", comment: "Toast after a tab was moved to another tab group; the argument is the group's name")
        ))
    }

    /// The Move to Group submenu of a tab's card and of the Tabs button.
    func moveToGroupMenu(tabID: String, staysInFront: Bool) -> UIMenu {
        func animated(_ change: () -> Void) {
            withAnimation(DCMotion.respecting(UIAccessibility.isReduceMotionEnabled, DCMotion.standard), change)
        }
        let groups = moveTargets(forTabID: tabID).map { target in
            UIAction(title: target.name, image: UIImage(systemName: target.id == nil ? "square.on.square" : "square.stack")) { [weak self] _ in
                DCHaptics.selection()
                animated { self?.moveTabFromUI(id: tabID, toGroup: target.id, staysInFront: staysInFront) }
            }
        }
        let new = UIAction(
            title: String(localized: "New Group", comment: "Tab overview menu: make an empty tab group"),
            image: UIImage(systemName: "plus"),
            attributes: tabs.canAddGroup ? [] : .disabled
        ) { [weak self] _ in
            DCHaptics.tap()
            self?.askForTabGroupName(.forTab(tabID, staysInFront: staysInFront))
        }
        return UIMenu(
            title: String(localized: "Move to Group", comment: "Tab menu: the list of tab groups this tab can go to"),
            image: UIImage(systemName: "square.stack"),
            children: groups + [UIMenu(title: "", options: .displayInline, children: [new])]
        )
    }
}
