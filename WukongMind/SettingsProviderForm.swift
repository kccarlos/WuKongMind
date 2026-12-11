import SwiftUI

// Shared pieces of AI model and provider setup, used by onboarding step 3,
// the "Connect an AI provider" sheet, and Settings › AI models. Each piece
// works on a `ModelScope` (one role, or both during onboarding) or on one
// provider's credentials.

/// Result of "Test & save".
enum ProviderTestState: Equatable {
    case idle
    case testing
    case success
    case failure(String)
}

/// Bindings into one provider's key and address.
@MainActor
struct ProviderBindings {
    let app: AppModel
    let provider: AIProvider

    var configuration: ProviderConfiguration { app.configurationBinding(for: provider) }

    func binding(_ keyPath: WritableKeyPath<ProviderConfiguration, String>) -> Binding<String> {
        let app = app
        let provider = provider
        return Binding(
            get: { app.configurationBinding(for: provider)[keyPath: keyPath] },
            set: { value in
                var updated = app.configurationBinding(for: provider)
                updated[keyPath: keyPath] = value
                app.setConfiguration(updated, for: provider)
            }
        )
    }
}

/// Bindings into the model a scope (one role, or both) runs with.
@MainActor
struct ModelScopeBindings {
    let app: AppModel
    let scope: ModelScope

    var selection: ModelSelection { app.selection(for: scope.primaryRole) }
    var provider: AIProvider { selection.provider }
    var providerBindings: ProviderBindings { ProviderBindings(app: app, provider: provider) }

    /// The model name; typing sets it for every role in the scope.
    var model: Binding<String> {
        let app = app
        let scope = scope
        return Binding(
            get: { app.selection(for: scope.primaryRole).model },
            set: { value in
                let provider = app.selection(for: scope.primaryRole).provider
                app.selectModel(ModelSelection(provider: provider, model: value), for: scope)
            }
        )
    }
}

/// Monogram tile for a provider (no brand artwork).
struct ProviderBadge: View {
    let provider: AIProvider
    var size: CGFloat = 36

    var body: some View {
        let local = provider.isLocalServer
        RoundedRectangle(cornerRadius: DCTheme.radiusSm, style: .continuous)
            .fill(DCTheme.ink)
            .frame(width: size, height: size)
            .overlay {
                if provider.isAppleIntelligence {
                    Image(systemName: "apple.intelligence")
                        .font(.system(size: size * 0.46, weight: .semibold))
                        .foregroundStyle(DCTheme.ground)
                } else if local {
                    Image(systemName: "desktopcomputer")
                        .font(.system(size: size * 0.44, weight: .semibold))
                        .foregroundStyle(DCTheme.ground)
                } else {
                    Text(String(provider.displayName.prefix(1)))
                        .font(.system(size: size * 0.48, weight: .bold, design: .rounded))
                        .foregroundStyle(DCTheme.ground)
                }
            }
            .accessibilityHidden(true)
    }
}

/// Menu that picks the provider for a scope's roles, with a "good to know"
/// per item.
struct ProviderMenu<Label: View>: View {
    @ObservedObject var app: AppModel
    let scope: ModelScope
    var identifier = "providerMenu"
    @ViewBuilder var label: () -> Label

    var body: some View {
        Menu {
            if scope != .role(.browserAgent) {
                Section("Built in — no key") {
                    item(.appleIntelligence)
                }
            }
            Section("Hosted — needs an API key") {
                ForEach(AIProvider.allCases.filter(\.requiresAPIKey)) { item($0) }
            }
            Section("On your computer — no key") {
                ForEach(AIProvider.allCases.filter(\.isLocalServer)) { item($0) }
            }
        } label: {
            label()
        }
        .accessibilityIdentifier(identifier)
    }

    private func item(_ provider: AIProvider) -> some View {
        Button {
            DCHaptics.tap()
            app.selectProvider(provider, for: scope)
        } label: {
            if provider == app.selection(for: scope.primaryRole).provider {
                SwiftUI.Label {
                    Text(provider.displayName)
                    Text(app.providerMenuSubtitle(for: provider))
                } icon: {
                    Image(systemName: "checkmark")
                }
            } else {
                Text(provider.displayName)
                Text(app.providerMenuSubtitle(for: provider))
            }
        }
        .disabled(!app.isProviderSelectable(provider))
    }
}

/// API key field with a Paste button and a Keychain status line.
struct APIKeyField: View {
    @ObservedObject var app: AppModel
    let provider: AIProvider
    var showsStatus = true
    /// Draws the rounded field surface around the text field only.
    var carded = false
    @FocusState private var isFocused: Bool

    private var bindings: ProviderBindings { ProviderBindings(app: app, provider: provider) }

    var body: some View {
        VStack(alignment: .leading, spacing: carded ? DCTheme.spacingS : 6) {
            if carded { field.fieldCard() } else { field }
            if showsStatus {
                let empty = bindings.configuration.apiKey.isEmpty
                SwiftUI.Label(
                    empty ? "No API key saved" : (app.settings.syncAPIKeys ? "Stored securely in iCloud Keychain" : "Stored securely in the iOS Keychain"),
                    systemImage: empty ? "key.slash" : "lock.shield.fill"
                )
                .font(.caption)
                .foregroundStyle(empty ? Color.secondary : DCTheme.success)
            }
        }
    }

    private var field: some View {
        let hasSavedKey = !bindings.configuration.apiKey.isEmpty
        return HStack(spacing: DCTheme.spacingS) {
            ZStack(alignment: .leading) {
                SecureField("Paste your API key", text: bindings.binding(\.apiKey))
                    .textContentType(.password)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .submitLabel(.done)
                    .focused($isFocused)
                    .opacity(hasSavedKey && !isFocused ? 0.01 : 1)
                    .accessibilityIdentifier("apiKeyField")
                if hasSavedKey && !isFocused {
                    // UIKit doesn't hit-test the near-transparent field, so
                    // the bullets take the tap and focus it to replace the key.
                    Text(verbatim: "••••••••••••••••")
                        .font(.body)
                        .foregroundStyle(.primary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                        .onTapGesture { isFocused = true }
                        .accessibilityIdentifier("apiKeyMaskedBullets")
                }
            }
            PasteButton(payloadType: String.self) { strings in
                guard let first = strings.first else { return }
                let key = first.trimmingCharacters(in: .whitespacesAndNewlines)
                Task { @MainActor in bindings.binding(\.apiKey).wrappedValue = key }
            }
            .labelStyle(.iconOnly)
            .buttonBorderShape(.roundedRectangle)
            .controlSize(.small)
            .tint(DCTheme.goldInk)
            .accessibilityIdentifier("pasteAPIKey")
        }
    }
}

/// Text field for a scope's model, with "Choose from list" backed by model
/// discovery.
struct ModelField: View {
    @ObservedObject var app: AppModel
    let scope: ModelScope
    @State private var showingList = false

    private var bindings: ModelScopeBindings { ModelScopeBindings(app: app, scope: scope) }

    var body: some View {
        let placeholder = scope == .role(.browserAgent)
            ? String(localized: "Choose a model", comment: "Placeholder for browser agent model field when no model is chosen")
            : bindings.provider.defaultModel
        HStack(spacing: DCTheme.spacingS) {
            TextField(placeholder, text: bindings.model)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.done)
                .accessibilityIdentifier("modelField")
            Button {
                showingList = true
            } label: {
                Image(systemName: "list.bullet")
                    .font(.body.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .buttonBorderShape(.roundedRectangle)
            .controlSize(.small)
            .tint(DCTheme.goldInk)
            .accessibilityLabel("Choose from list")
            .accessibilityIdentifier("chooseModel")
        }
        .sheet(isPresented: $showingList) {
            ModelListSheet(app: app, scope: scope)
        }
    }
}

/// Searchable list of the provider's models (discovered on open), plus
/// favorites, the other role's model, and the default.
struct ModelListSheet: View {
    @ObservedObject var app: AppModel
    let scope: ModelScope
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    /// Nil until the sheet has asked: it is loading if there is no cached list.
    @State private var loading: Bool?
    @State private var error: String?

    private var isLoading: Bool { loading ?? (app.discoveredModels[bindings.provider] == nil) }
    private var bindings: ModelScopeBindings { ModelScopeBindings(app: app, scope: scope) }
    private var discovered: [DiscoveredModel] { app.discoveredModels[bindings.provider] ?? [] }

    private func isCompatibleModel(_ model: String) -> Bool {
        guard scope == .role(.browserAgent) else { return true }
        return ModelSelection(provider: bindings.provider, model: model).supportsToolCalling
    }

    private var suggestions: [DiscoveredModel] {
        let provider = bindings.provider
        var models = [provider.defaultModel]
        for role in ModelRole.allCases where app.selection(for: role).provider == provider {
            models.append(app.selection(for: role).model)
        }
        for favorite in app.settings.favoriteModels where favorite.provider == provider {
            models.append(favorite.model)
        }
        let byID = Dictionary(uniqueKeysWithValues: discovered.map { ($0.id, $0) })
        var seen = Set<String>()
        return models
            .filter { !$0.isEmpty && isCompatibleModel($0) && seen.insert($0).inserted }
            .map { byID[$0] ?? DiscoveredModel(id: $0) }
    }

    private var filtered: [DiscoveredModel] {
        let compatible = discovered.filter { isCompatibleModel($0.id) }
        let trimmed = query.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return compatible }
        return compatible.filter { model in
            model.id.localizedCaseInsensitiveContains(trimmed)
                || (model.displayName?.localizedCaseInsensitiveContains(trimmed) ?? false)
        }
    }

    var body: some View {
        NavigationStack {
            DelayedProgressView(isLoading: isLoading) { phase in
                List {
                    Section("Suggested") {
                        ForEach(suggestions) { row($0) }
                    }
                    Section {
                        if phase != .done {
                            HStack(spacing: DCTheme.spacingS) {
                                ProgressView()
                                Text("Loading models…").foregroundStyle(.secondary)
                            }
                            .opacity(phase == .spinner ? 1 : 0)
                        } else if let error {
                            VStack(alignment: .leading, spacing: 6) {
                                SwiftUI.Label("Couldn’t load models", systemImage: "exclamationmark.triangle.fill")
                                    .foregroundStyle(DCTheme.warning)
                                Text(error).font(.footnote).foregroundStyle(.secondary)
                                Button("Try again") { Task { await load() } }
                            }
                        } else if filtered.isEmpty {
                            Text(query.isEmpty ? "No models found." : "No models match “\(query)”.")
                                .foregroundStyle(.secondary)
                        } else {
                            ForEach(filtered) { row($0) }
                        }
                    } header: {
                        Text("Available from \(bindings.provider.displayName)")
                    } footer: {
                        if bindings.provider.requiresAPIKey && bindings.providerBindings.configuration.apiKey.isEmpty {
                            Text("Add your API key to see every model.")
                        }
                    }
                }
            }
            .searchable(text: $query, prompt: "Search models")
            .navigationTitle("Choose a model")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                }
            }
            .task {
                if app.discoveredModels[bindings.provider] == nil { await load() } else { loading = false }
            }
        }
        .presentationDetents([.medium, .large])
        .dcFormSheet()
    }

    private func row(_ model: DiscoveredModel) -> some View {
        Button {
            DCHaptics.tap()
            bindings.model.wrappedValue = model.id
            dismiss()
        } label: {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: model.title)
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                    if model.distinctDisplayName != nil {
                        Text(verbatim: model.id)
                            .font(DCType.code)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer()
                if model.id == bindings.selection.model {
                    Image(systemName: "checkmark").foregroundStyle(DCTheme.goldInk)
                }
            }
        }
    }

    private func load() async {
        loading = true
        error = nil
        error = await app.loadModelsInline(provider: bindings.provider)
        loading = false
    }
}

/// Inline result line for "Test & save".
struct ProviderTestStatusView: View {
    let state: ProviderTestState

    var body: some View {
        switch state {
        case .idle:
            EmptyView()
        case .testing, .success:
            HStack(spacing: DCTheme.spacingS) {
                DCAgentRing(state: state == .testing ? .working : .done, size: 14, lineWidth: 1.5)
                if state == .testing {
                    Text("Testing connection…")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                } else {
                    Text("Connected — you’re ready to go.")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(DCTheme.goldInk)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityValue(
                state == .success
                    ? String(localized: "Saved", comment: "Accessibility value of the ring on a saved note or provider test row")
                    : (AgentRingState.working.accessibilityValue ?? "")
            )
            .accessibilityIdentifier(state == .success ? "providerTestSuccess" : "providerTestTesting")
        case .failure(let message):
            VStack(alignment: .leading, spacing: 2) {
                SwiftUI.Label("Couldn’t connect", systemImage: "exclamationmark.triangle.fill")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(DCTheme.danger)
                Text(message)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("providerTestFailure")
        }
    }
}

extension AppModel {
    /// Saves a scope's model and its provider's settings (Keychain for
    /// keys), then tests the provider.
    func testAndSaveProvider(scope: ModelScope = .role(.assistant)) async -> ProviderTestState {
        let role = scope.primaryRole
        let selection = selection(for: role)
        let provider = selection.provider
        var model = selection.model.trimmingCharacters(in: .whitespacesAndNewlines)
        if model.isEmpty {
            if role == .browserAgent {
                let failure = String(localized: "Choose a model for the agent first.", comment: "Test & save for browser agent without a model chosen")
                recordProviderCheck(.failed(failure), provider: provider, configuration: settings.configuration(for: provider), model: "")
                return .failure(failure)
            }
            model = provider.defaultModel
        }
        if model != selection.model { selectModel(ModelSelection(provider: provider, model: model), for: scope) }
        return await testAndSaveProvider(provider, role: role)
    }

    /// Saves a provider's key and address (trimmed), then tests them. With
    /// `role`, the result is stale when that role switches provider meanwhile.
    func testAndSaveProvider(_ provider: AIProvider, role: ModelRole? = nil) async -> ProviderTestState {
        var configuration = settings.configuration(for: provider)
        configuration.apiKey = configuration.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        configuration.baseURL = configuration.baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        if configuration.baseURL.isEmpty { configuration.baseURL = provider.defaultBaseURL }
        if configuration != settings.configuration(for: provider) { setConfiguration(configuration, for: provider) }
        let model = role.map { selection(for: $0).model }
        if provider.requiresAPIKey && configuration.apiKey.isEmpty {
            let failure = String(localized: "Paste your \(provider.displayName) API key first.", comment: "Test & save without a key; the argument is the provider name")
            recordProviderCheck(.failed(failure), provider: provider, configuration: configuration, model: model)
            return .failure(failure)
        }
        saveSettings()
        flushPendingSaves()
        let checkID = recordProviderCheck(.testing, provider: provider, configuration: configuration, model: model)
        let result = if let role { await testConnection(for: role) } else { await testConnection(provider: provider) }
        // A suspended test only owns the status it originally recorded.
        let ownsCheck = providerChecks[provider]?.id == checkID
        switch result {
        case .success where ownsCheck:
            DCHaptics.success()
            providerChecks[provider]?.phase = .ok
            return .success
        case .failure(let message) where ownsCheck:
            DCHaptics.warning()
            providerChecks[provider]?.phase = .failed(message)
            return .failure(message)
        default:
            if ownsCheck { providerChecks[provider] = nil }
            let stillTesting = role.map { isTestingConnection(for: $0) } ?? isTestingConnection(for: provider)
            return stillTesting ? .testing : .idle
        }
    }
}

/// Card-style provider setup (onboarding and the "Connect an AI provider" sheet).
struct ProviderSetupForm: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ObservedObject var app: AppModel
    /// Onboarding sets both roles; the setup sheet the role(s) not ready.
    let scope: ModelScope
    /// First-run step 1 lists the providers itself and tests with its own
    /// Continue: no provider menu, no captions and no "Test & save" button.
    var isCompact = false
    @Environment(\.openInAppWebPage) private var openInAppWebPage
    @State private var showingAdvanced = false

    private var scopeBindings: ModelScopeBindings { ModelScopeBindings(app: app, scope: scope) }
    private var bindings: ProviderBindings { scopeBindings.providerBindings }
    private var provider: AIProvider { scopeBindings.provider }
    private var state: ProviderTestState {
        app.providerTestState(for: provider, model: app.selection(for: scope.primaryRole).model)
    }
    private var guide: ProviderGuide { ProviderGuide.guide(for: provider) }

    var body: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingL) {
            if !isCompact { providerPicker }
            credentials
            if !provider.isAppleIntelligence { modelSection }
            if isCompact {
                ProviderTestStatusView(state: state)
            } else {
                testSection
            }
        }
        .onChange(of: provider) {
            showingAdvanced = false
        }
        .onAppear {
            // New users get Apple Intelligence when it's usable (once).
            app.applyAppleIntelligenceDefaultIfNeeded()
        }
    }

    private var providerPicker: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingS) {
            fieldLabel("Provider")
            ProviderMenu(app: app, scope: scope) {
                HStack(spacing: DCTheme.spacingM) {
                    ProviderBadge(provider: provider)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(provider.displayName)
                            .font(.body.weight(.semibold))
                            .foregroundStyle(.primary)
                        Text(guide.blurb)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
                .contentShape(Rectangle())
                .dcCard()
            }
            .buttonStyle(.plain)
            Text(scope != .role(.browserAgent) && app.appleIntelligenceStatus.isAvailable
                ? "Not sure? Apple Intelligence works right away. If you already pay for a provider, you can use it instead."
                : "Not sure? If you already pay for one, use it. OpenRouter is an easy start.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var credentials: some View {
        if provider.isAppleIntelligence {
            AppleIntelligenceStatusView(app: app, carded: true)
        } else if provider.requiresAPIKey {
            VStack(alignment: .leading, spacing: DCTheme.spacingS) {
                HStack {
                    fieldLabel("API key")
                    Spacer()
                    Button {
                        if !openInAppWebPage(guide.link) {
                            app.openProviderGuideLink(guide.link)
                        }
                    } label: {
                        SwiftUI.Label("Get a key", systemImage: "arrow.up.right.square")
                            .font(.footnote.weight(.semibold))
                    }
                    .accessibilityHint(guide.linkTitle)
                    .accessibilityIdentifier("getAPIKeyLink")
                }
                APIKeyField(app: app, provider: provider, carded: true)
                if !isCompact {
                    DisclosureGroup(isExpanded: $showingAdvanced) {
                        baseURLField.fieldCard().padding(.top, DCTheme.spacingS)
                    } label: {
                        Text("Advanced: custom base URL")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    .tint(.secondary)
                }
            }
        } else {
            VStack(alignment: .leading, spacing: DCTheme.spacingS) {
                HStack {
                    fieldLabel("Server address")
                    Spacer()
                    Button {
                        if !openInAppWebPage(guide.link) {
                            app.openProviderGuideLink(guide.link)
                        }
                    } label: {
                        SwiftUI.Label(guide.linkTitle, systemImage: "arrow.down.circle")
                            .font(.footnote.weight(.semibold))
                    }
                }
                baseURLField.fieldCard()
                if let note = guide.note {
                    SwiftUI.Label(note, systemImage: "info.circle")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private var baseURLField: some View {
        TextField(provider.defaultBaseURL, text: bindings.binding(\.baseURL))
            .textContentType(.URL)
            .keyboardType(.URL)
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
            .submitLabel(.done)
            .accessibilityIdentifier("baseURLField")
    }

    private var modelSection: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingS) {
            fieldLabel("Model")
            ModelField(app: app, scope: scope).fieldCard()
            if !isCompact {
                Text("A good default is filled in. Tap the list button to see every model.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var testSection: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingS) {
            Button {
                Task { await app.testAndSaveProvider(scope: scope) }
            } label: {
                HStack(spacing: DCTheme.spacingS) {
                    if state == .testing {
                        ProgressView().tint(DCTheme.goldInk)
                    } else {
                        Image(systemName: state == .success ? "checkmark.circle.fill" : "bolt.horizontal.circle")
                    }
                    Text(state == .success ? "Saved" : "Test & save")
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(DCActionButtonStyle(prominent: false))
            .disabled(state == .testing)
            .accessibilityIdentifier("testAndSaveProvider")
            ProviderTestStatusView(state: state)
                .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: state)
        }
    }

    private func fieldLabel(_ text: LocalizedStringKey) -> some View {
        Text(text)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.primary)
    }
}

private struct FieldCardModifier: ViewModifier {
    func body(content: Content) -> some View {
        content
            .padding(.horizontal, DCTheme.spacingM)
            .frame(minHeight: DCTheme.controlHeight + 4)
            .background(
                DCTheme.surface,
                in: RoundedRectangle(cornerRadius: DCTheme.controlCornerRadius, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: DCTheme.controlCornerRadius, style: .continuous)
                    .stroke(DCTheme.border)
            }
    }
}

extension View {
    /// Rounded surface around a text field (onboarding and cards).
    func fieldCard() -> some View {
        modifier(FieldCardModifier())
    }
}

/// Sheet shown when a shared link needs an AI provider first. It sets up
/// the role the link needs.
struct ProviderSetupSheet: View {
    @ObservedObject var app: AppModel
    @Environment(\.dismiss) private var dismiss
    /// Fixed when the sheet opens, so it doesn't change while the user types.
    @State private var scope: ModelScope

    init(app: AppModel, role: ModelRole) {
        self.app = app
        _scope = State(initialValue: .role(role))
    }

    private var state: ProviderTestState {
        let role = scope.primaryRole
        return app.providerTestState(for: app.selection(for: role).provider, model: app.selection(for: role).model)
    }

    private var intro: String {
        switch scope {
        case .role(let role):
            String(localized: "\(role.title) uses its own model. Choose one to continue; you can change it in Settings › AI models.", comment: "Setup sheet for one model role. The placeholder is the role's name: Summaries or Agent.")
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: DCTheme.spacingL) {
                    Text(intro)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    ProviderSetupForm(app: app, scope: scope)
                }
                .padding(DCTheme.spacingL)
                .frame(maxWidth: DCTheme.contentMaxWidth)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(DCTheme.pageBackground)
            .navigationTitle("Connect an AI provider")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Later") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .fontWeight(.semibold)
                        .disabled(!scope.roles.allSatisfy { app.isProviderReady(for: $0) })
                }
            }
        }
        .onChange(of: state) {
            if state == .success {
                Task {
                    try? await Task.sleep(for: .milliseconds(700))
                    dismiss()
                }
            }
        }
        .dcFormSheet()
    }
}
