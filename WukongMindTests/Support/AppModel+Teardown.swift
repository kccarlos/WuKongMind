import UIKit
@testable import WukongMind

extension AppModel {
    /// For a test's teardown: drops every tab's web view. WebKit keeps a page it is still working on alive
    /// after its owner is gone, and with it a web content process that lives to the end of the whole run
    /// (the unit tests ended with 73 of them, 7.7 GB).
    func unloadWebViewsForTeardown() {
        tabs.tabs.forEach { $0.browser.unloadWebView() }
    }
}
