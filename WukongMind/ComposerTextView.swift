import SwiftUI
import UIKit

/// The composer's text and focus. While the box is on screen the text view's storage is the
/// only copy: a key never copies it into a String, so a pasted book stays quick to edit.
/// Only what the views around it draw from is published.
@MainActor
final class ComposerDraft: ObservableObject {
    @Published private(set) var isEmpty = true
    @Published private(set) var hasText = false
    /// Drives first responder, and follows it.
    @Published var isFocused = false
    /// What was in the box when dictation began; the transcript is added after it.
    /// Nil when no dictation owns the draft.
    private(set) var dictationBase: String?
    /// Something other than dictation changed the box while dictation owned it.
    var onDictationOverridden: () -> Void = {}
    /// An "@" was typed where a word starts; its place in the text.
    var onAtSign: (Int) -> Void = { _ in }
    private var view: ComposerUITextView?
    /// The text while there is no view.
    private var unmounted = ""
    private var isWriting = false

    /// Copies the whole text: for sending, parking and dictation, not for every key.
    var text: String { view?.text ?? unmounted }

    /// A write from outside the box: a suggestion, a kept or parked question, a clear.
    func set(_ text: String) {
        overrideDictation()
        write(text)
    }

    func userEdited() {
        // `unmarkText` inside `write` can report an edit of its own.
        guard !isWriting else { return }
        overrideDictation()
        view?.textChanged()
        refresh()
    }

    /// Takes out the "@" at `place`, if it is still there.
    func removeAtSign(at place: Int) {
        let text = self.text as NSString
        guard place < text.length, ["@", "＠"].contains(text.substring(with: NSRange(location: place, length: 1))) else { return }
        set(text.replacingCharacters(in: NSRange(location: place, length: 1), with: ""))
    }

    func beginDictation() { dictationBase = text }

    func endDictation() { dictationBase = nil }

    func apply(transcript: String) {
        guard let base = dictationBase, !transcript.isEmpty else { return }
        write(DictationText.joined(base: base, transcript: transcript))
    }

    func attach(_ new: ComposerUITextView) {
        new.text = text
        view = new
        unmounted = ""
    }

    func detach(_ old: ComposerUITextView) {
        guard view === old else { return }
        unmounted = old.text
        view = nil
    }

    private func overrideDictation() {
        guard dictationBase != nil else { return }
        dictationBase = nil
        onDictationOverridden()
    }

    private func write(_ text: String) {
        if let view {
            isWriting = true
            view.unmarkText()
            view.text = text
            view.textChanged()
            isWriting = false
        } else {
            unmounted = text
        }
        refresh()
    }

    private func refresh() {
        let string: NSString = view?.textStorage.mutableString ?? (unmounted as NSString)
        let empty = string.length == 0
        // Stops at the first character that shows.
        let shows = string.rangeOfCharacter(from: CharacterSet.whitespacesAndNewlines.inverted).location != NSNotFound
        if isEmpty != empty { isEmpty = empty }
        if hasText != shows { hasText = shows }
    }
}

/// The composer's text view: 1 to 5 lines tall, then it scrolls.
final class ComposerUITextView: UITextView {
    /// A longer text fills 5 lines whatever the width, so its height is not measured.
    private static let longestMeasured = 2_000
    private static let maxLines: CGFloat = 5
    var wantsFocus = false

    /// Takes or gives up the keyboard once the current update is over. Inside `updateUIView` UIKit makes SwiftUI look up its
    /// responders, so SwiftUI measures the views around the box, which need the box it is updating: a circle it never
    /// leaves (a card with a `ViewThatFits` over the box was enough).
    func applyFocusAfterUpdate() {
        guard wantsFocus != isFirstResponder else { return }
        DispatchQueue.main.async { [weak self] in self?.applyFocus() }
    }

    private func applyFocus() {
        guard window != nil, wantsFocus != isFirstResponder else { return }
        if wantsFocus {
            becomeFirstResponder()
        } else {
            resignFirstResponder()
        }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        applyFocusAfterUpdate()
    }

    func height(for width: CGFloat) -> CGFloat {
        // As tall as a SwiftUI field: no leading under the last line.
        let line = font?.lineHeight ?? 0, leading = font?.leading ?? 0
        let insets = textContainerInset.top + textContainerInset.bottom
        let tallest = (line * Self.maxLines + leading * (Self.maxLines - 1) + insets).rounded(.up)
        guard textStorage.length <= Self.longestMeasured else { return tallest }
        let fits = sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        return min(tallest, max(fits - leading, line + insets).rounded(.up))
    }

    func textChanged() {
        if bounds.width > 0, abs(height(for: bounds.width) - bounds.height) > 0.5 {
            invalidateIntrinsicContentSize()
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        // A box that just grew has scrolled to the caret already: show its first line again.
        if textStorage.length <= Self.longestMeasured, contentOffset.y > 0, contentSize.height - (font?.leading ?? 0) <= bounds.height + 0.5 {
            contentOffset.y = 0
        }
    }

    /// Plain text, put in without asking the delegate: UIKit's own paste asks it later, and a
    /// pasted new line would read as Return.
    override func paste(_ sender: Any?) {
        if let string = UIPasteboard.general.string { insertText(string) }
    }
}

struct ComposerTextView: UIViewRepresentable {
    let draft: ComposerDraft
    /// Passed as a value so a change of it updates the view.
    let isFocused: Bool
    /// The placeholder, which VoiceOver reads as the box's name.
    let label: String
    let onSend: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> ComposerUITextView {
        let view = ComposerUITextView()
        view.font = .preferredFont(forTextStyle: .subheadline)
        view.adjustsFontForContentSizeCategory = true
        view.textColor = UIColor(DCTheme.ink)
        view.backgroundColor = .clear
        // The padding is the view's own, so a tap anywhere in the box lands on the text view.
        view.textContainerInset = UIEdgeInsets(top: 11, left: DCTheme.space3, bottom: 11, right: DCTheme.space3)
        view.textContainer.lineFragmentPadding = 0
        // The status bar tap belongs to the chat above.
        view.scrollsToTop = false
        view.returnKeyType = .send
        view.accessibilityIdentifier = "agentPromptInput"
        view.registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: ComposerUITextView, _) in
            view.invalidateIntrinsicContentSize()
        }
        view.delegate = context.coordinator
        draft.attach(view)
        return view
    }

    func updateUIView(_ view: ComposerUITextView, context: Context) {
        context.coordinator.parent = self
        view.accessibilityLabel = label
        view.wantsFocus = isFocused
        view.applyFocusAfterUpdate()
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: ComposerUITextView, context: Context) -> CGSize? {
        let width = proposal.width ?? uiView.bounds.width
        let measured = width.isFinite && width > 0 ? width : max(uiView.bounds.width, 300)
        // Little room (large text, keyboard up): the text scrolls in the box instead of drawing outside it.
        return CGSize(width: width, height: min(uiView.height(for: measured), proposal.height ?? .infinity))
    }

    static func dismantleUIView(_ view: ComposerUITextView, coordinator: Coordinator) {
        coordinator.parent.draft.detach(view)
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ComposerTextView

        private var typedAtSign: Int?

        init(_ parent: ComposerTextView) { self.parent = parent }

        /// "@" at the start, or after a space or a Chinese character; inside an address ("me@example.org") it is only a letter.
        static func startsMention(_ text: NSString, at place: Int) -> Bool {
            guard place > 0 else { return true }
            guard place <= text.length, let before = UnicodeScalar(text.character(at: place - 1)) else { return false }
            return !before.isASCII || CharacterSet.whitespacesAndNewlines.contains(before)
        }

        /// Return sends, also while a run is going. A pasted new line is a new line;
        /// with marked text Return belongs to the input method.
        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            typedAtSign = (text == "@" || text == "＠") && Self.startsMention(textView.textStorage.mutableString, at: range.location) ? range.location : nil
            guard text == "\n", textView.markedTextRange == nil else { return true }
            if parent.draft.hasText { parent.onSend() }
            return false
        }

        func textViewDidChange(_ textView: UITextView) {
            parent.draft.userEdited()
            if let place = typedAtSign {
                typedAtSign = nil
                parent.draft.onAtSign(place)
            }
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            if !parent.draft.isFocused { parent.draft.isFocused = true }
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            (textView as? ComposerUITextView)?.wantsFocus = false
            if parent.draft.isFocused { parent.draft.isFocused = false }
        }
    }
}
