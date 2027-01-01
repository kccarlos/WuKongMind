import SwiftUI

/// What a reading can do besides pause: back and forward 15 s, the speed and a sleep timer. One row under the
/// Listen button of the text that is loaded in the player, and nothing under the others.
struct ReadAloudControls: View {
    @ObservedObject var podcast: PodcastController
    /// The `readAloud` id of the text above the row.
    let id: String
    var showsTime = true

    var body: some View {
        if podcast.player.playlist?.id == PodcastController.readAloudPlaylistID(id) {
            ReadAloudTransport(podcast: podcast, player: podcast.player, showsTime: showsTime)
        }
    }
}

private struct ReadAloudTransport: View {
    let podcast: PodcastController
    @ObservedObject var player: PodcastPlayer
    let showsTime: Bool

    var body: some View {
        // At the largest text the time has its own line.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 2) {
                skips
                time.padding(.leading, 6)
                Spacer(minLength: 8)
                options
            }
            VStack(alignment: .leading, spacing: 0) {
                time
                HStack(spacing: 2) {
                    skips
                    Spacer(minLength: 8)
                    options
                }
            }
        }
        .foregroundStyle(DCTheme.ink)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("readAloudControls")
    }

    @ViewBuilder private var skips: some View {
        skip(-15, symbol: "gobackward.15", label: Text("Back 15 seconds", comment: "Read aloud button"), id: "readAloudBack")
        skip(15, symbol: "goforward.15", label: Text("Forward 15 seconds", comment: "Read aloud button"), id: "readAloudForward")
    }

    private func skip(_ seconds: TimeInterval, symbol: String, label: Text, id: String) -> some View {
        Button {
            DCHaptics.tap()
            player.skip(by: seconds)
        } label: {
            Image(systemName: symbol)
        }
        .buttonStyle(DCIconButtonStyle())
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .disabled(!player.canSkip)
        .opacity(player.canSkip ? 1 : 0.4)
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }

    @ViewBuilder private var time: some View {
        if showsTime {
            let timeline = player.timeline
            Text(verbatim: "\(DockText.clock(timeline.elapsed(player.position))) / \(DockText.clock(timeline.total))")
                .font(.caption.monospacedDigit())
                .foregroundStyle(DCTheme.inkMuted)
                .lineLimit(1)
                .accessibilityIdentifier("readAloudTime")
        }
    }

    private var options: some View {
        ReadAloudOptions(podcast: podcast, speed: player.rate, sleepMinutes: player.sleepMinutes).equatable()
    }
}

/// The speed and the sleep timer. It compares equal while only the time moves, so an open menu stays still.
private struct ReadAloudOptions: View, Equatable {
    let podcast: PodcastController
    let speed: Double
    let sleepMinutes: Int?

    private static let sleepChoices = [5, 15, 30, 60]

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.podcast === rhs.podcast && lhs.speed == rhs.speed && lhs.sleepMinutes == rhs.sleepMinutes
    }

    var body: some View {
        Menu {
            Picker(selection: Binding(get: { speed }, set: { podcast.setSpeed($0) })) {
                ForEach(ReadAloudSpeed.choices, id: \.self) { choice in
                    Text(verbatim: ReadAloudSpeed.label(choice)).tag(choice)
                }
            } label: {
                Text("Speed", comment: "Read aloud menu: how fast it speaks")
            }
            .pickerStyle(.inline)
            Picker(selection: Binding(get: { sleepMinutes }, set: { podcast.player.setSleepTimer(minutes: $0) })) {
                Text("Off").tag(Int?.none)
                ForEach(Self.sleepChoices, id: \.self) { minutes in
                    Text(verbatim: Self.label(minutes)).tag(Int?.some(minutes))
                }
            } label: {
                Label {
                    Text("Sleep timer", comment: "Read aloud menu: pause after some minutes")
                } icon: {
                    Image(systemName: "moon.zzz")
                }
            }
            .pickerStyle(.menu)
        } label: {
            HStack(spacing: 4) {
                if sleepMinutes != nil { Image(systemName: "moon.zzz.fill") }
                Text(verbatim: ReadAloudSpeed.label(speed)).monospacedDigit()
            }
            .font(.subheadline.weight(.semibold))
            .padding(.horizontal, 8)
            .frame(minWidth: DCTheme.controlHeight, minHeight: DCTheme.controlHeight)
            .contentShape(Rectangle())
        }
        .accessibilityLabel(Text("Speed and sleep timer", comment: "Accessibility label of the read aloud menu"))
        .accessibilityValue(Text(verbatim: value))
        .accessibilityIdentifier("readAloudOptions")
    }

    private var value: String {
        let speed = ReadAloudSpeed.label(speed)
        guard let sleepMinutes else { return speed }
        return "\(speed), \(String(localized: "Sleep timer")) \(Self.label(sleepMinutes))"
    }

    private static func label(_ minutes: Int) -> String { SettingsVoicePage.duration(Double(minutes) * 60) }
}
