import SwiftUI

// MARK: - Read aloud

/// Reads a summary aloud with the speech engines; tapping again pauses.
struct ReadAloudButton: View {
    @ObservedObject var podcast: PodcastController
    let id: String
    let title: String
    /// Made only when the button is tapped.
    let text: () -> String
    var compact = false

    init(podcast: PodcastController, id: String, title: String, text: @autoclosure @escaping () -> String, compact: Bool = false) {
        self.podcast = podcast; self.id = id; self.title = title; self.text = text; self.compact = compact
    }

    var body: some View {
        let reading = podcast.isReadingAloud(id)
        Button {
            DCHaptics.tap()
            podcast.readAloud(id: id, title: title, text: text())
        } label: {
            if compact {
                Image(systemName: reading ? "pause.circle" : "speaker.wave.2")
            } else {
                Label(reading ? "Pause" : "Listen", systemImage: reading ? "pause.circle" : "speaker.wave.2")
            }
        }
        .accessibilityLabel(reading ? Text("Pause") : Text("Read aloud", comment: "Button: reads the summary aloud"))
        .accessibilityIdentifier("readAloud-\(id)")
    }
}
