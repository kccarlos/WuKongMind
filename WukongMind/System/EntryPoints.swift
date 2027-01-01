import AppIntents
import Foundation

// What the widgets and the controls open. Compiled into the app and WukongMindWidgets: the extension only names the
// intent, and because of `openAppWhenRun` the system runs it in the app. There is no `wukongmind://` link for these: any
// web page could open such a link, and one of them turns on the microphone.

struct NewSearchIntent: AppIntent {
    static let title: LocalizedStringResource = "New Search"
    static let description = IntentDescription(
        "Opens an empty tab in WukongMind, ready for search words or an address.",
        categoryName: "Browse"
    )
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        EntryPoint.search.open()
        return .result()
    }
}

struct NewQuestionIntent: AppIntent {
    static let title: LocalizedStringResource = "New Question"
    static let description = IntentDescription(
        "Opens the Agent in an empty tab in WukongMind, ready for your question.",
        categoryName: "Browse"
    )
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        EntryPoint.ask.open()
        return .result()
    }
}

struct StartVoiceChatIntent: AppIntent {
    static let title: LocalizedStringResource = "Start a Voice Chat"
    static let description = IntentDescription(
        "Starts a voice chat about the page in WukongMind. If voice isn’t set up yet, opens its settings.",
        categoryName: "Listen"
    )
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        EntryPoint.voice.open()
        return .result()
    }
}

enum EntryPoint: String, CaseIterable {
    case search, ask, voice

    @MainActor
    fileprivate func open() {
        #if !WIDGET_EXTENSION
        switch self {
        case .search: SystemEntry.send(.newSearch)
        case .ask: SystemEntry.send(.newQuestion)
        case .voice: SystemEntry.send(.startVoice)
        }
        #endif
    }

    #if DEBUG && !WIDGET_EXTENSION
    /// `-dc-entry search|ask|voice`: a launch from that widget, for UI tests.
    @MainActor
    static func performDebugLaunchArgument() async {
        switch AssistantDebug.value("-dc-entry").flatMap(EntryPoint.init(rawValue:)) {
        case .search: _ = try? await NewSearchIntent().perform()
        case .ask: _ = try? await NewQuestionIntent().perform()
        case .voice: _ = try? await StartVoiceChatIntent().perform()
        case nil: break
        }
    }
    #endif
}
