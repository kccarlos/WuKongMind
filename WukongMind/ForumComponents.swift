import SwiftUI

// Reusable forum UI: icons, tiles, rows, the Add site sheet, the pinned-forums
// editor, and the remove-forum confirmation.

// MARK: - Icon

/// Whether forum icons load from the forum's site. DEBUG builds turn this off
/// with `-dc-no-forum-icons` (implied by `-dc-sample`), so screenshots show
/// letter monograms instead of third-party logos.
enum ForumIconPolicy {
    static let loadsRemoteIcons: Bool = {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        return !arguments.contains("-dc-no-forum-icons") && !arguments.contains("-dc-sample")
        #else
        return true
        #endif
    }()
}

/// A forum's icon: its touch icon/favicon when it loads, otherwise a monogram
/// on the forum's tint (stable per host).
struct ForumIcon: View {
    let siteURL: String
    let name: String
    var iconURL: URL?
    var size: CGFloat = DCTheme.forumTileIcon

    init(siteURL: String, name: String, iconURL: URL? = nil, size: CGFloat = DCTheme.forumTileIcon) {
        self.siteURL = siteURL
        self.name = name
        self.iconURL = ForumIconPolicy.loadsRemoteIcons ? iconURL : nil
        self.size = size
    }

    init(forum: Forum, size: CGFloat = DCTheme.forumTileIcon) {
        self.init(siteURL: forum.siteURL, name: forum.displayName, iconURL: forum.iconURL, size: size)
    }

    init(suggested: SuggestedSite, size: CGFloat = DCTheme.forumTileIcon) {
        self.init(siteURL: suggested.siteURL, name: suggested.name, iconURL: nil, size: size)
    }

    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: size * DCTheme.forumIconCornerRatio, style: .continuous)
    }

    var body: some View {
        ZStack {
            if let iconURL {
                AsyncImage(
                    url: iconURL,
                    transaction: Transaction(animation: DCMotion.respecting(UIAccessibility.isReduceMotionEnabled, DCMotion.quick))
                ) { phase in
                    if case .success(let image) = phase {
                        image
                            .resizable()
                            .interpolation(.high)
                            .scaledToFit()
                            .frame(width: size, height: size)
                            .background(Color.white)
                            .transition(.opacity)
                    } else {
                        monogram
                    }
                }
            } else {
                monogram
            }
        }
        .frame(width: size, height: size)
        .clipShape(shape)
        .overlay { shape.strokeBorder(Color.primary.opacity(0.08)) }
        .accessibilityHidden(true)
    }

    private var monogram: some View {
        let tint = DCTheme.forumTint(for: siteURL)
        return ZStack {
            tint
            Text(Self.initial(of: name, siteURL: siteURL))
                .font(.system(size: size * 0.46, weight: .bold, design: .rounded))
                .foregroundStyle(.white)
                .minimumScaleFactor(0.5)
        }
    }

    /// First letter of the name, skipping a leading "The"; the host otherwise.
    static func initial(of name: String, siteURL: String) -> String {
        var words = name.split(separator: " ")
        if words.count > 1, words.first?.lowercased() == "the" { words.removeFirst() }
        let source = words.first.map(String.init) ?? ForumSite.host(of: siteURL)
        return source.first(where: { $0.isLetter || $0.isNumber }).map { String($0).uppercased() } ?? "#"
    }
}

// MARK: - Tile and rows

/// A forum in a list (Recent, switcher).
struct ForumRow: View {
    let forum: Forum
    var detail: String?
    var iconSize: CGFloat = 36
    var isCurrent = false

    var body: some View {
        HStack(spacing: DCTheme.spacingM) {
            ForumIcon(forum: forum, size: iconSize)
            VStack(alignment: .leading, spacing: 1) {
                Text(forum.displayName)
                    .font(.body.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Text(detail ?? forum.host)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
            if isCurrent {
                Image(systemName: "checkmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                    .accessibilityHidden(true)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isCurrent ? [.isButton, .isSelected] : .isButton)
    }
}

// MARK: - Forum switcher (browser bar)

// MARK: - Add site

/// Adds a site by URL or host to Home's Sites grid. A forum of a supported
/// platform is validated (basic-info.json) with inline progress and errors and
/// joins the forum directory; any other site is just pinned and opened.
/// `onAdded` runs after the sheet dismisses.
struct AddForumSheet: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var app: AppModel
    var initialAddress = ""
    var initialPin = true
    let onAdded: (Forum) -> Void

    @State private var address = ""
    @State private var pin = true
    @State private var isAdding = false
    @State private var errorMessage: String?
    @State private var addTask: Task<Void, Never>?
    @FocusState private var focused: Bool

    private var trimmed: String { address.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: DCTheme.spacingS) {
                        Image(systemName: "globe")
                            .foregroundStyle(.secondary)
                            .accessibilityHidden(true)
                        TextField("example.com" as String, text: $address)  // An address example: not translated
                            .textContentType(.URL)
                            .keyboardType(.URL)
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                            .submitLabel(.done)
                            .focused($focused)
                            .onSubmit(add)
                            .disabled(isAdding)
                            .accessibilityLabel("Site address")
                            .accessibilityIdentifier("addForumAddress")
                        if isAdding {
                            ProgressView().controlSize(.small)
                        }
                    }
                    .onChange(of: address) { errorMessage = nil }
                } header: {
                    Text("Site address")
                } footer: {
                    if let errorMessage {
                        Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(DCTheme.danger)
                    } else if isAdding {
                        Text("Checking the site…")
                    } else {
                        Text("Paste any page of a site, or type its address.")
                    }
                }

                Section {
                    Toggle(isOn: $pin) {
                        Label("Pin to Home", systemImage: "pin")
                    }
                    .disabled(isAdding)
                }
            }
            .navigationTitle("Add Site")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        addTask?.cancel()
                        dismiss()
                    }
                    .keyboardShortcut(.cancelAction)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Add", action: add)
                        .fontWeight(.semibold)
                        .disabled(trimmed.isEmpty || isAdding)
                        .accessibilityIdentifier("addForumConfirm")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .dcFormSheet()
        .interactiveDismissDisabled(isAdding)
        .onAppear {
            address = initialAddress
            pin = initialPin
            focused = true
        }
    }

    private func add() {
        guard !trimmed.isEmpty, !isAdding else { return }
        isAdding = true
        errorMessage = nil
        let address = trimmed
        let pin = pin
        addTask = Task {
            do {
                let forum = try await app.addForum(fromAddress: address, pin: pin)
                DCHaptics.success()
                isAdding = false
                dismiss()
                onAdded(forum)
            } catch is CancellationError {
                isAdding = false
            } catch {
                DCHaptics.warning()
                isAdding = false
                errorMessage = (error as? LocalizedError)?.errorDescription
                    ?? String(localized: "Couldn’t reach that site. Check the address and your connection.", comment: "Add site error fallback")
            }
        }
    }
}

// MARK: - Pinned editor

/// Reorder or unpin pinned sites (the accessible alternative to dragging tiles).
struct PinnedForumsEditor: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var app: AppModel

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(app.pinnedForums) { forum in
                        ForumRow(forum: forum, iconSize: 32)
                    }
                    .onMove(perform: app.movePinned)
                    .onDelete { offsets in
                        let forums = offsets.map { app.pinnedForums[$0] }
                        forums.forEach(app.unpin)
                    }
                } footer: {
                    Text("Drag to reorder. Unpinned sites stay under Recent.")
                }
            }
            .environment(\.editMode, .constant(.active))
            .navigationTitle("Pinned Sites")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                }
            }
            .overlay {
                if app.pinnedForums.isEmpty {
                    ContentUnavailableView("No pinned sites", systemImage: "pin.slash")
                }
            }
        }
        .dcFormSheet()
    }
}

// MARK: - Remove confirmation

extension View {
    /// Asks whether to keep or delete a forum's saved data before removing it.
    /// With `target`, only presents for that forum, so on iPad the popover
    /// points at its tile or row instead of the middle of the list.
    func forumRemovalDialog(_ forum: Binding<Forum?>, app: AppModel, for target: Forum? = nil) -> some View {
        confirmationDialog(
            forum.wrappedValue.map { String(localized: "Remove \($0.displayName)?", comment: "Confirmation title; the placeholder is the site name") }
                ?? String(localized: "Remove site?"),
            isPresented: Binding(
                get: { forum.wrappedValue.map { target == nil || $0.siteURL == target?.siteURL } ?? false },
                set: { if !$0 { forum.wrappedValue = nil } }
            ),
            titleVisibility: .visible,
            presenting: forum.wrappedValue
        ) { target in
            Button("Remove Site", role: .destructive) {
                app.removeSite(siteURL: target.siteURL, deleteData: false)
            }
            Button("Remove and Delete Its Data", role: .destructive) {
                app.removeSite(siteURL: target.siteURL, deleteData: true)
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Its saved summaries, chats, agent runs, and followed discussions can be kept or deleted.")
        }
    }
}
