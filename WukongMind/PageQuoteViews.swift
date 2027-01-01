import SwiftUI

/// The selected passage over the composer, until it is sent or removed.
struct PageQuoteBanner: View {
    let quote: PageQuote
    /// A run goes: a question with a passage waits for its end.
    let isWaiting: Bool
    let onRemove: () -> Void

    var body: some View {
        HStack(spacing: DCTheme.space2) {
            VStack(alignment: .leading, spacing: DCTheme.space1) {
                QuotedText(text: quote.excerpt)
                    .accessibilityLabel(Text("Selected text: \(quote.excerpt)", comment: "VoiceOver: the passage quoted over the composer"))
                    .accessibilityIdentifier("pageQuote")
                if quote.isCut {
                    note(Text("Only the first \(PageSelection.limit) characters are used.", comment: "Under a long selected passage that was cut"))
                        .accessibilityIdentifier("pageQuoteCut")
                }
                if isWaiting {
                    note(Text("The Agent is busy. Send this when it has finished.", comment: "Under a quoted passage while the Agent works on something else"))
                        .accessibilityIdentifier("pageQuoteWaiting")
                }
            }
            Spacer(minLength: 0)
            Button(action: onRemove) {
                Image(systemName: "xmark")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(DCTheme.inkMuted)
                    .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityLabel(Text("Remove selected text", comment: "VoiceOver: button that takes the quoted passage off the composer"))
            .accessibilityIdentifier("pageQuoteRemove")
        }
        // The box and the keyboard need the room at the largest sizes.
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .accessibilityElement(children: .contain)
    }

    private func note(_ text: Text) -> some View {
        text.font(.caption).foregroundStyle(DCTheme.inkMuted).fixedSize(horizontal: false, vertical: true)
    }
}

/// Two lines of a passage beside a gold stroke.
struct QuotedText: View {
    let text: String
    var color = DCTheme.inkMuted

    var body: some View {
        Text(verbatim: text)
            .font(.footnote)
            .foregroundStyle(color)
            .lineLimit(2)
            .padding(.leading, DCTheme.space2)
            .padding(.vertical, 2)
            .overlay(alignment: .leading) {
                Capsule().fill(DCTheme.gold).frame(width: 2).accessibilityHidden(true)
            }
    }
}
