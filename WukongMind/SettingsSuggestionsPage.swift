import SwiftUI

// Settings › Agent › Suggestions.

struct SettingsSuggestionsPage: View {
    @ObservedObject var app: AppModel

    @State private var draft = ""
    @State private var addRefusal: SuggestionList.Refusal?
    /// The row being edited, and the one whose edit was refused.
    @State private var editing: SuggestionEntry?
    @State private var editText = ""
    @State private var refused: (id: String, why: SuggestionList.Refusal)?
    @State private var confirmsRestore = false

    private var list: [SuggestionEntry]? { app.settings.suggestions }
    private var isFull: Bool { (list ?? SuggestionList.defaults).count >= SuggestionList.maxCount }

    var body: some View {
        List {
            Section {
                ForEach(SuggestionList.shown(list)) { entry in row(entry) }
                    .onDelete { app.settings.suggestions = SuggestionList.deleting($0, from: list) }
                    .onMove { app.settings.suggestions = SuggestionList.moving($0, to: $1, in: list) }
            } footer: {
                Text("Shown above the message box on every page, after the Agent's own next steps. Syncs with iCloud.", comment: "Settings › Agent › Suggestions footer under the list")
            }

            Section {
                HStack {
                    TextField(text: $draft) {
                        Text("What should the Agent do?", comment: "Settings › Agent › Suggestions placeholder of the field that adds a suggestion")
                    }
                    .submitLabel(.done)
                    .onSubmit(add)
                    .disabled(isFull)
                    .accessibilityIdentifier("suggestionAddField")
                    Button(action: add) {
                        Text("Add", comment: "Settings › Agent › Suggestions button adding the typed suggestion").fontWeight(.semibold)
                    }
                    .buttonStyle(.borderless)
                    .disabled(isFull || draft.trimmingCharacters(in: .whitespaces).isEmpty)
                    .accessibilityIdentifier("suggestionAdd")
                }
            } header: {
                Text("Add your own", comment: "Settings › Agent › Suggestions section header above the add field")
            } footer: {
                VStack(alignment: .leading, spacing: DCTheme.spacingXS) {
                    if let why = isFull ? .full : addRefusal { refusalLine(why) }
                    Text("End it with … to fill the box instead of sending at once.", comment: "Settings › Agent › Suggestions footer under the add field")
                }
            }

            Section {
                Button {
                    if SuggestionList.hasOwnText(list) { confirmsRestore = true } else { restore() }
                } label: {
                    Text("Restore Defaults", comment: "Settings › Agent › Suggestions button bringing back the built-in suggestions")
                }
                .accessibilityIdentifier("suggestionRestore")
            }
        }
        .listStyle(.insetGrouped)
        .dcGroupedBackground()
        .tint(DCTheme.goldInk)
        .navigationTitle(Text("Suggestions", comment: "Accessibility label of the suggestion row above the Agent composer"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { EditButton() }
        .onChange(of: draft) {
            if draft.count > SuggestionList.maxLength { draft = String(draft.prefix(SuggestionList.maxLength)) }
            addRefusal = nil
        }
        .alert(
            Text("Edit Suggestion", comment: "Settings › Agent › Suggestions title of the editing alert"),
            isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } }),
            presenting: editing
        ) { entry in
            TextField(text: $editText) { EmptyView() }
            Button("Save") { save(entry) }
            Button("Cancel", role: .cancel) {}
        }
        .alert(
            Text("Restore the default suggestions?", comment: "Settings › Agent › Suggestions confirmation title"),
            isPresented: $confirmsRestore
        ) {
            Button(role: .destructive, action: restore) {
                Text("Restore Defaults", comment: "Settings › Agent › Suggestions button bringing back the built-in suggestions")
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Your own suggestions are removed.", comment: "Settings › Agent › Suggestions confirmation message before restoring the defaults")
        }
    }

    private func row(_ entry: SuggestionEntry) -> some View {
        Button {
            editText = SuggestionList.text(of: entry)
            editing = entry
        } label: {
            VStack(alignment: .leading, spacing: DCTheme.spacingXS) {
                HStack(spacing: DCTheme.space3) {
                    // A built-in keeps its icon; the others line up with it.
                    Group {
                        if entry.text == nil, let symbol = PageSuggestion(rawValue: entry.id)?.systemImage {
                            Image(systemName: symbol).foregroundStyle(DCTheme.goldInk)
                        } else {
                            Color.clear.frame(height: 1)
                        }
                    }
                    .frame(width: 20)
                    .accessibilityHidden(true)
                    Text(verbatim: SuggestionList.text(of: entry))
                        .foregroundStyle(DCTheme.ink)
                }
                if let refused, refused.id == entry.id { refusalLine(refused.why).font(.footnote) }
            }
        }
        .accessibilityIdentifier("suggestionEntry")
    }

    private func refusalLine(_ why: SuggestionList.Refusal) -> some View {
        Group {
            switch why {
            case .empty: Text("Add some words first.", comment: "Settings › Agent › Suggestions: the typed suggestion has no words")
            case .duplicate: Text("You already have this suggestion.", comment: "Settings › Agent › Suggestions: the typed text is already in the list")
            case .full: Text("You have \(SuggestionList.maxCount) suggestions, the most there can be.", comment: "Settings › Agent › Suggestions: the list is full")
            }
        }
        .foregroundStyle(DCTheme.cinnabar)
        .accessibilityIdentifier("suggestionRefusal")
    }

    private func add() {
        guard !draft.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        switch SuggestionList.adding(draft, to: list) {
        case .success(let next):
            app.settings.suggestions = next
            draft = ""
        case .failure(let why):
            addRefusal = why
        }
    }

    private func save(_ entry: SuggestionEntry) {
        refused = nil
        switch SuggestionList.editing(entry.id, to: editText, in: list) {
        case .success(let next): app.settings.suggestions = next
        case .failure(let why): refused = (entry.id, why)
        }
    }

    /// The six ids, never `nil`: iCloud would bring the old list back.
    private func restore() {
        refused = nil
        app.settings.suggestions = SuggestionList.defaults
    }
}
