import UIKit

extension WorkspaceCommand {
    /// ⌘1 to ⌘9: the tab's number, where 9 means the last tab.
    var tabNumber: Int? { rawValue.hasPrefix("tab") ? Int(rawValue.dropFirst(3)) : nil }
}

extension BrowserTabs {
    /// The tab ⌘1 to ⌘9 goes to, as in Safari: by its place in the group shown, and 9 is always the last one.
    func tabID(number: Int) -> String? {
        let shown = shownTabs
        if number == 9 { return shown.last?.id }
        return shown.indices.contains(number - 1) ? shown[number - 1].id : nil
    }
}

extension SiteViewPolicy {
    /// The next preset up or down from `percent`; the same at either end.
    static func nextPreset(from percent: Int, up: Bool) -> Int {
        (up ? presets.first { $0 > percent } : presets.last { $0 < percent }) ?? percent
    }
}

extension AppModel {
    /// ⌘+, ⌘− and ⌘0: one step of the site's Text Size (the page menu's list), or back to 100%.
    func stepPageZoom(_ command: WorkspaceCommand, in browser: ForumBrowserModel) {
        guard !browser.showsForumsHome, let url = browser.currentURL else { return }
        let percent = siteView(for: url).textPercent
        let next = command == .actualSize ? 100 : SiteViewPolicy.nextPreset(from: percent, up: command == .zoomIn)
        if next != percent {
            setTextPercent(next, on: url)
            browser.applyPageZoom()
        }
        UIAccessibility.post(notification: .announcement, argument: (Double(next) / 100).formatted(.percent))
    }
}

/// ⌘1 to ⌘9 and the zoom keys (⌘= is ⌘+ without Shift), before the page's own keys, like ⌃Tab. The tab keys have no
/// title: nine more rows would fill the list of shortcuts. In some launches of the simulator ⌘+ and ⌘- do not arrive,
/// from here or from a menu (⌘= and ⌘0 always do); the cause is not known.
enum TabKeyCommands {
    static let zoom: [String: WorkspaceCommand] = ["+": .zoomIn, "=": .zoomIn, "-": .zoomOut, "0": .actualSize]

    static func make() -> [UIKeyCommand] {
        let titles = [
            "+": String(localized: "Zoom In", comment: "Keyboard shortcut (⌘+): larger text on the page"),
            "-": String(localized: "Zoom Out", comment: "Keyboard shortcut (⌘-): smaller text on the page"),
            "0": String(localized: "Actual Size", comment: "Keyboard shortcut (⌘0): the page's text at 100%"),
        ]
        return ((1...9).map(String.init) + zoom.keys.sorted()).map { input in
            let command = UIKeyCommand(input: input, modifierFlags: .command, action: #selector(UIResponder.dcHandleTabOrZoomKeyCommand(_:)))
            command.discoverabilityTitle = titles[input]
            command.wantsPriorityOverSystemBehavior = true
            return command
        }
    }

    /// What a key does; nil when it is not one of these.
    static func command(for input: String) -> WorkspaceCommand? { zoom[input] ?? WorkspaceCommand(rawValue: "tab" + input) }
}

extension UIResponder {
    @objc fileprivate func dcHandleTabOrZoomKeyCommand(_ sender: UIKeyCommand) {
        sender.input.flatMap(TabKeyCommands.command)?.post()
    }
}
