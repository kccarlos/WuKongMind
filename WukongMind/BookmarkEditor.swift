import SwiftUI

/// What the editor over the Bookmarks list changes.
enum BookmarkEditing: Identifiable {
    case bookmark(Bookmark)
    case folder(BookmarkFolder)
    case newFolder(parent: String)

    var id: String {
        switch self {
        case .bookmark(let bookmark): "bookmark-\(bookmark.id)"
        case .folder(let folder): "folder-\(folder.id)"
        case .newFolder(let parent): "new-\(parent)"
        }
    }
}

/// Title, address and folder of a bookmark, or name and place of a folder.
struct BookmarkEditor: View {
    let editing: BookmarkEditing
    @ObservedObject var model: BookmarkListModel
    @State private var name: String
    @State private var address: String
    @State private var folder: String
    @State private var problem: BookmarkEditResult?
    @State private var isSaving = false
    @FocusState private var nameFocused: Bool
    @Environment(\.dismiss) private var dismiss

    init(editing: BookmarkEditing, model: BookmarkListModel) {
        self.editing = editing
        self.model = model
        switch editing {
        case .bookmark(let bookmark):
            _name = State(initialValue: bookmark.title)
            _address = State(initialValue: bookmark.url)
            _folder = State(initialValue: model.tree.folder(ofPage: bookmark.url))
        case .folder(let folder):
            _name = State(initialValue: folder.name)
            _address = State(initialValue: "")
            _folder = State(initialValue: folder.parent)
        case .newFolder(let parent):
            _name = State(initialValue: "")
            _address = State(initialValue: "")
            _folder = State(initialValue: parent)
        }
    }

    private var isBookmark: Bool { if case .bookmark = editing { true } else { false } }

    private var title: Text {
        switch editing {
        case .bookmark: Text("Edit Bookmark", comment: "Title of the sheet that changes a bookmark")
        case .folder: Text("Edit Folder", comment: "Title of the sheet that changes a bookmark folder")
        case .newFolder: Text("New Folder", comment: "Bookmarks: button and title of the sheet that makes a folder")
        }
    }

    private var canSave: Bool {
        !isSaving && (isBookmark ? BookmarkStore.pageURL(typed: address) != nil : BookmarkFolder.cleanName(name) != nil)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if isBookmark {
                        TextField(text: $name) { Text("Title", comment: "Field: a bookmark's title") }
                            .accessibilityIdentifier("bookmarkEditName")
                        TextField("Address", text: $address, axis: .vertical)
                            .keyboardType(.URL)
                            .textContentType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .accessibilityIdentifier("bookmarkEditAddress")
                    } else {
                        TextField(text: $name) { Text("Name") }
                            .focused($nameFocused)
                            .onSubmit { if canSave { save() } }
                            .accessibilityIdentifier("bookmarkEditName")
                    }
                } footer: {
                    if let message { message.foregroundStyle(DCTheme.danger).accessibilityIdentifier("bookmarkEditProblem") }
                }
                Section { folderPicker }
            }
            .dcGroupedBackground()
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", role: .cancel) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save", action: save)
                        .fontWeight(.semibold)
                        .disabled(!canSave)
                        .accessibilityIdentifier("bookmarkEditSave")
                }
            }
        }
        .onAppear { if case .newFolder = editing { nameFocused = true } }
        .interactiveDismissDisabled(isSaving)
    }

    private var folderPicker: some View {
        let own: String? = if case .folder(let folder) = editing { folder.id } else { nil }
        return Picker(selection: $folder) {
            Text("Bookmarks").tag(BookmarkFolder.top)
            ForEach(model.tree.outline(excluding: own)) { folder in
                Text(verbatim: String(repeating: "\u{2003}", count: model.tree.depth(of: folder.id)) + folder.name).tag(folder.id)
            }
        } label: {
            Text("Folder", comment: "Field: the bookmark folder an item is in")
        }
        .pickerStyle(.navigationLink)
        .accessibilityIdentifier("bookmarkEditFolder")
    }

    private var message: Text? {
        switch problem {
        case nil, .saved: nil
        case .exists: Text("Another bookmark has this address.", comment: "Error when editing a bookmark")
        case .invalid: isBookmark
            ? Text("Enter a web address that starts with http or https.", comment: "Error when editing a bookmark")
            : Text("A folder can't be moved into itself.", comment: "Error when editing a bookmark folder")
        case .full: Text("There are too many folders, or they are too deep.", comment: "Error when adding or moving a bookmark folder")
        case .failed: Text("Couldn't save the change.", comment: "Error when editing bookmarks")
        }
    }

    private func save() {
        isSaving = true
        Task {
            let result = switch editing {
            case .bookmark(let bookmark): await model.edit(bookmark, address: address, title: name, folder: folder)
            case .folder(let edited): await model.edit(edited, name: name, parent: folder)
            case .newFolder: await model.addFolder(name: name, in: folder)
            }
            isSaving = false
            if result == .saved { dismiss() } else { problem = result }
        }
    }
}
