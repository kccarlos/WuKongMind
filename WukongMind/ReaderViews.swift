import SwiftUI
import WebKit

/// The page menu's row: only on a page with an article.
struct ReaderMenuItem: View {
    let app: AppModel
    let browser: ForumBrowserModel
    @ObservedObject var reader: PageReader

    var body: some View {
        if reader.isOffered || reader.webView != nil {
            Button { app.toggleReader(in: browser) } label: {
                Label {
                    if reader.webView == nil {
                        Text("Show Reader", comment: "Page menu row: shows the article alone, without the page around it")
                    } else {
                        Text("Hide Reader", comment: "Page menu row and button: back from the article alone to the page")
                    }
                } icon: {
                    Image(systemName: "doc.plaintext")
                }
            }
            .accessibilityIdentifier("forumMenuReader")
        }
    }
}

/// Puts the Reader over the tab's page while it is open.
struct ReaderOverPage: ViewModifier {
    @ObservedObject var browser: ForumBrowserModel
    @ObservedObject var reader: PageReader
    /// Home or the address suggestions are over the page.
    let isCovered: Bool
    /// Room for the address bar at the top.
    let topInset: CGFloat
    let ignoresBottomSafeArea: Bool
    /// A swipe from the edge belongs to something above the page.
    let isSwipeOff: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityVoiceOverEnabled) private var isVoiceOverOn

    init(browser: ForumBrowserModel, isCovered: Bool, topInset: CGFloat, ignoresBottomSafeArea: Bool, isSwipeOff: Bool) {
        self.browser = browser
        reader = browser.reader
        self.isCovered = isCovered
        self.topInset = topInset
        self.ignoresBottomSafeArea = ignoresBottomSafeArea
        self.isSwipeOff = isSwipeOff
    }

    func body(content: Content) -> some View {
        ZStack {
            content
                .allowsHitTesting(reader.webView == nil)
            if let webView = reader.webView {
                ReaderWebHost(webView: webView)
                    .id(ObjectIdentifier(webView))
                    .ignoresSafeArea(.container, edges: ignoresBottomSafeArea ? .bottom : [])
                    .ignoresSafeArea(.keyboard, edges: .bottom)
                    .background { LeadingEdgeSwipe(isOn: !isCovered && !isSwipeOff, onSwipe: reader.hide) }
                    .overlay(alignment: .topTrailing) { controls }
                    .allowsHitTesting(!isCovered)
                    .accessibilityHidden(isCovered)
                    .accessibilityAction(.escape, reader.hide)
                    .transition(.opacity)
            }
        }
        .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: reader.webView == nil)
    }

    /// They go with the bar while the person reads on, and come back with it.
    private var controls: some View {
        let isAway = browser.isChromeMinimized && !isVoiceOverOn
        return ReaderControls(styles: reader.styles, onClose: reader.hide)
            .padding(.top, topInset + DCTheme.spacingS)
            .padding(.trailing, DCTheme.spacingM)
            .opacity(isAway ? 0 : 1)
            .allowsHitTesting(!isAway)
            .accessibilityHidden(isAway)
            .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: isAway)
    }
}

private struct ReaderWebHost: UIViewRepresentable {
    let webView: WKWebView

    func makeUIView(context: Context) -> WKWebView {
        webView.accessibilityIdentifier = "readerPage"
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

/// Text size, font and background, and the way back to the page.
private struct ReaderControls: View {
    @ObservedObject var styles: ReaderStyleStore
    let onClose: () -> Void
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        HStack(spacing: 0) {
            Menu {
                ControlGroup {
                    Button { styles.style.size -= 1 } label: {
                        Label { Text("Smaller text", comment: "Reader menu button") } icon: { Image(systemName: "textformat.size.smaller") }
                    }
                    .disabled(styles.style.size == 0)
                    Button { styles.style.size += 1 } label: {
                        Label { Text("Larger text", comment: "Reader menu button") } icon: { Image(systemName: "textformat.size.larger") }
                    }
                    .disabled(styles.style.size == ReaderStyle.scales.count - 1)
                }
                // Stays open: one often taps more than once.
                .menuActionDismissBehavior(.disabled)
                Picker(selection: $styles.style.font) {
                    ForEach(ReaderStyle.Font.allCases, id: \.self) { Text(verbatim: $0.title) }
                } label: {
                    Text("Font", comment: "Reader menu: heading over the fonts")
                }
                .pickerStyle(.inline)
                Picker(selection: $styles.style.background) {
                    ForEach(ReaderStyle.Background.allCases, id: \.self) { Text(verbatim: $0.title) }
                } label: {
                    Text("Background", comment: "Reader menu: heading over the background colors")
                }
                .pickerStyle(.inline)
            } label: {
                icon("textformat.size")
            }
            .menuOrder(.fixed)
            .accessibilityLabel(Text("Text size, font and background", comment: "Button over the Reader that opens its menu"))
            .accessibilityIdentifier("readerStyle")
            Button(action: onClose) { icon("xmark") }
                .accessibilityLabel(Text("Hide Reader", comment: "Page menu row and button: back from the article alone to the page"))
                .accessibilityIdentifier("readerClose")
        }
        .buttonStyle(.plain)
        .modifier(PhoneBarGlassSurface(reduceTransparency: reduceTransparency, increasedContrast: contrast == .increased))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("readerControls")
    }

    private func icon(_ name: String) -> some View {
        Image(systemName: name)
            .font(.system(size: 17, weight: .medium))
            .foregroundStyle(DCTheme.ink)
            .frame(width: 46, height: 44)
            .contentShape(Rectangle())
    }
}
