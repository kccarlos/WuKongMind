import AppIntents
import SwiftUI
import WidgetKit

// Ways into the app from the Home Screen, the Lock Screen and Control Center. Nothing is read or stored here: no App Group,
// no network. What each one opens: System/EntryPoints.swift.

@main
struct WukongMindWidgets: WidgetBundle {
    var body: some Widget {
        EntryWidget()
        SearchLockScreenWidget()
        AskLockScreenWidget()
        VoiceLockScreenWidget()
        if #available(iOS 18, *) {
            SearchControl()
            AskControl()
            VoiceControl()
        }
    }
}

/// The widgets never change: one entry for good.
private struct StaticProvider: TimelineProvider {
    struct Entry: TimelineEntry { let date = Date.now }

    func placeholder(in context: Context) -> Entry { Entry() }
    func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) { completion(Entry()) }
    func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
        completion(Timeline(entries: [Entry()], policy: .never))
    }
}

// MARK: Home Screen

private struct EntryWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "home", provider: StaticProvider()) { _ in EntryWidgetContent() }
            .configurationDisplayName("WukongMind")
            .description("Search, ask the Agent or start a voice chat.")
            .supportedFamilies([.systemSmall, .systemMedium])
    }
}

private struct EntryWidgetContent: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var scheme
    @Environment(\.widgetRenderingMode) private var mode

    var body: some View {
        EntryWidgetView(isWide: family == .systemMedium)
            .containerBackground(EntryWidgetColors(scheme, mode).ground, for: .widget)
    }
}

// MARK: Lock Screen

private struct SearchLockScreenWidget: Widget {
    var body: some WidgetConfiguration { lockScreenWidget(.search, "Opens an empty tab, ready to type.") }
}

private struct AskLockScreenWidget: Widget {
    var body: some WidgetConfiguration { lockScreenWidget(.ask, "Opens the Agent, ready for your question.") }
}

private struct VoiceLockScreenWidget: Widget {
    var body: some WidgetConfiguration { lockScreenWidget(.voice, "Starts a voice chat.") }
}

private func lockScreenWidget(_ entry: EntryPoint, _ description: LocalizedStringResource) -> some WidgetConfiguration {
    StaticConfiguration(kind: "lockScreen.\(entry.rawValue)", provider: StaticProvider()) { _ in
        EntryLockScreenView(entry: entry).containerBackground(.clear, for: .widget)
    }
    .configurationDisplayName(entry.title)
    .description(description)
    .supportedFamilies([.accessoryCircular])
}

// MARK: Control Center, the Lock Screen's buttons and the Action button

@available(iOS 18, *)
private struct SearchControl: ControlWidget {
    var body: some ControlWidgetConfiguration { control(.search, NewSearchIntent(), "Opens an empty tab, ready to type.") }
}

@available(iOS 18, *)
private struct AskControl: ControlWidget {
    var body: some ControlWidgetConfiguration { control(.ask, NewQuestionIntent(), "Opens the Agent, ready for your question.") }
}

@available(iOS 18, *)
private struct VoiceControl: ControlWidget {
    var body: some ControlWidgetConfiguration { control(.voice, StartVoiceChatIntent(), "Starts a voice chat.") }
}

@available(iOS 18, *)
private func control(_ entry: EntryPoint, _ intent: some AppIntent, _ description: LocalizedStringResource) -> some ControlWidgetConfiguration {
    StaticControlConfiguration(kind: "control.\(entry.rawValue)") {
        ControlWidgetButton(action: intent) { Label { Text(entry.title) } icon: { Image(systemName: entry.symbol) } }
    }
    .displayName(entry.title)
    .description(description)
}
