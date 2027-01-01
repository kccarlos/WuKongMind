import AppIntents
import SwiftUI
import WidgetKit

// How the widgets look. Compiled into the app too, so tests can draw them. They show fixed words only, never a page,
// a bookmark or a chat: the Home Screen and the Lock Screen are outside the app lock.

extension EntryPoint {
    var symbol: String {
        switch self {
        case .search: "magnifyingglass"
        case .ask: "sparkles"
        case .voice: "waveform"
        }
    }

    var title: LocalizedStringResource {
        switch self {
        case .search: "Search"
        case .ask: "Ask the Agent"
        case .voice: "Voice Chat"
        }
    }
}

/// Runs the entry's intent.
struct EntryButton<Label: View>: View {
    let entry: EntryPoint
    @ViewBuilder let label: Label

    var body: some View {
        Group {
            switch entry {
            case .search: Button(intent: NewSearchIntent()) { label }
            case .ask: Button(intent: NewQuestionIntent()) { label }
            case .voice: Button(intent: StartVoiceChatIntent()) { label }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(entry.title))
    }
}

/// The app's colors by hand: the extension does not have DesignSystem.swift.
struct EntryWidgetColors {
    let ground, field, ink, muted, accent, wash: Color

    init(_ scheme: ColorScheme, _ mode: WidgetRenderingMode) {
        guard mode == .fullColor else {
            // Tinted and clear Home Screens keep only the opacity.
            (ground, field, ink) = (.clear, .primary.opacity(0.14), .primary)
            (muted, accent, wash) = (.primary.opacity(0.8), .primary, .primary.opacity(0.14))
            return
        }
        let dark = scheme == .dark
        func color(_ light: UInt32, _ darkHex: UInt32) -> Color {
            let hex = dark ? darkHex : light
            return Color(red: Double(hex >> 16 & 0xFF) / 255, green: Double(hex >> 8 & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
        }
        ground = color(0xF7F3EA, 0x14110E)
        field = color(0xFFFDF8, 0x2A251E)
        ink = color(0x1A1612, 0xF4EEE2)
        muted = color(0x5F574C, 0xB3A998)
        accent = color(0x8A6200, 0xE8BD55)
        wash = color(0xF6ECD0, 0x3A2F14)
    }
}

/// The Home Screen widget: the search field above, the Agent and voice below.
struct EntryWidgetView: View {
    let isWide: Bool
    @Environment(\.colorScheme) private var scheme
    @Environment(\.widgetRenderingMode) private var mode

    var body: some View {
        let colors = EntryWidgetColors(scheme, mode)
        VStack(spacing: 10) {
            EntryButton(entry: .search) { field(colors) }
            HStack(spacing: 10) {
                tile(.ask, isWide ? "Ask the Agent" : "Ask", colors)
                tile(.voice, isWide ? "Voice Chat" : "Voice", colors)
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        .lineLimit(1)
        .minimumScaleFactor(0.7)
    }

    private func field(_ colors: EntryWidgetColors) -> some View {
        HStack(spacing: 8) {
            Image(systemName: EntryPoint.search.symbol)
                .font(.body.weight(.semibold))
                .foregroundStyle(colors.accent)
                .widgetAccentable()
            Text(isWide ? "Search or enter address" : "Search")
                .font(.subheadline)
                .foregroundStyle(colors.muted)
            Spacer(minLength: 0)
            if isWide, mode == .fullColor { BrandMark(size: 24) }
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(colors.field, in: Capsule())
        .contentShape(Capsule())
    }

    private func tile(_ entry: EntryPoint, _ title: LocalizedStringKey, _ colors: EntryWidgetColors) -> some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let layout = isWide ? AnyLayout(HStackLayout(spacing: 8)) : AnyLayout(VStackLayout(spacing: 3))
        return EntryButton(entry: entry) {
            layout {
                Image(systemName: entry.symbol)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(colors.accent)
                    .widgetAccentable()
                Text(title)
                    .font(isWide ? .subheadline.weight(.medium) : .caption.weight(.medium))
                    .foregroundStyle(colors.ink)
            }
            .padding(.horizontal, 10)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(colors.wash, in: shape)
            .contentShape(shape)
        }
    }
}

/// A round Lock Screen widget: one entry.
struct EntryLockScreenView: View {
    let entry: EntryPoint

    var body: some View {
        EntryButton(entry: entry) {
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: entry.symbol)
                    .font(.title2.weight(.semibold))
                    .widgetAccentable()
            }
            .clipShape(Circle())
            .contentShape(Circle())
        }
    }
}
