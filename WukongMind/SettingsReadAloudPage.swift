import SwiftUI

/// Settings › Read aloud: who speaks when a summary or an answer is read, what that costs, and Google's voice.
struct SettingsReadAloudPage: View {
    @ObservedObject var app: AppModel

    private var inUse: PodcastEngineChoice { app.podcast.engineInUse }

    var body: some View {
        Form {
            Section {
                LabeledContent {
                    Text(inUse.label)
                } label: {
                    Text("Speaks now", comment: "Settings › Read aloud: the engine that is used at the moment")
                }
                .accessibilityIdentifier("readAloudEngineInUse")
                if app.podcast.engineSelection() == .needsKey {
                    NavigationLink(value: SettingsPage.provider) {
                        Label("Add a Google Gemini or Vertex AI key", systemImage: "key")
                    }
                }
            } footer: {
                Text(verbatim: Self.cost(of: app))
                    .accessibilityIdentifier("readAloudCost")
            }

            Section {
                Picker(selection: $app.settings.podcast.engine) {
                    ForEach([PodcastEngineChoice.automatic, .onDevice, .google]) { choice in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(choice.label)
                            Text(verbatim: Self.detail(of: choice))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .tag(choice)
                    }
                } label: {
                    Text("Voices", comment: "Settings › Read aloud: which speech engine to use")
                }
                .pickerStyle(.inline)
                .labelsHidden()
            } header: {
                Text("Voices", comment: "Settings › Read aloud: which speech engine to use")
            }

            if inUse == .google {
                Section {
                    Picker("Voice", selection: $app.settings.podcast.voiceA) {
                        ForEach(VoiceCatalog.voices) { item in
                            Text(verbatim: "\(item.name) · \(item.style)").tag(item.name)
                        }
                    }
                    .accessibilityIdentifier("readAloudVoice")
                } footer: {
                    Text("Voice names and styles are Google’s.", comment: "Settings › Read aloud: below the picker of Google's voices")
                }
            } else {
                Section {} footer: {
                    Text("The best installed voice for the text’s language is used. You can add better ones in the Settings app, under Accessibility.", comment: "Settings › Read aloud: about the built-in voices")
                }
            }
        }
        .formStyle(.grouped)
        .onChange(of: [inUse.rawValue, app.settings.podcast.voiceA]) { app.podcast.voiceChanged() }
        .accessibilityIdentifier("settingsReadAloud")
    }

    static func cost(of app: AppModel) -> String {
        switch app.podcast.engineInUse {
        case .google:
            String(localized: "Each text you listen to is sent to Google, and Google charges your key for it.", comment: "Settings › Read aloud: what Google's voices cost")
        case .onDevice, .automatic:
            String(localized: "Free. The text stays on this device.", comment: "Settings › Read aloud: what the built-in voices cost")
        }
    }

    static func detail(of choice: PodcastEngineChoice) -> String {
        switch choice {
        case .automatic:
            String(localized: "Google voices when you have a Google key, which costs money. Otherwise this device.", comment: "Settings › Read aloud: what Automatic does")
        case .onDevice:
            String(localized: "Free, also without a connection", comment: "Settings › Read aloud: about the built-in voices")
        case .google:
            String(localized: "More natural. Paid with your Google key.", comment: "Settings › Read aloud: about Google's voices")
        }
    }
}
