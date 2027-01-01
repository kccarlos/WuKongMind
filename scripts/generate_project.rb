#!/usr/bin/env ruby

require "xcodeproj"
require "fileutils"

root = File.expand_path("..", __dir__)

# Signing team: $DEVELOPMENT_TEAM, else Config/DevelopmentTeam.txt (git-ignored;
# see Config/DevelopmentTeam.example.txt), else WukongMind's default team
# (simulator and unsigned builds with CODE_SIGNING_ALLOWED=NO still work).
team_file = File.join(root, "Config", "DevelopmentTeam.txt")
development_team = ENV["DEVELOPMENT_TEAM"]&.strip
if development_team.nil? && File.file?(team_file)
  development_team = File.readlines(team_file, chomp: true)
    .map(&:strip)
    .reject { |line| line.empty? || line.start_with?("#") }
    .first
    .to_s
end
development_team = "GV776BZVA8" if development_team.nil?

# Every identifier derives from one prefix, so a fork can build under its own
# IDs: BUNDLE_ID_PREFIX=com.example.dc ruby scripts/generate_project.rb
bundle_id_prefix = ENV["BUNDLE_ID_PREFIX"].to_s.strip
bundle_id_prefix = "io.github.kccarlos.wukongmind" if bundle_id_prefix.empty?
unless bundle_id_prefix.match?(/\A[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+\z/)
  abort "BUNDLE_ID_PREFIX must be a reverse-DNS identifier (got #{bundle_id_prefix.inspect})"
end
build_number = ENV["BUILD_NUMBER"].to_s.strip
build_number = "1" if build_number.empty?
# Major version only: release.yml ships MAJOR.YYMMDD.BUILD
# (scripts/ci/check-release-version.sh).
marketing_version = "1"

# Settings every target shares. DC_APP_GROUP feeds the entitlements files;
# DC_IDENTIFIER_PREFIX feeds the Info.plist keys AppIdentity.swift reads.
identity_settings = {
  "DC_APP_GROUP" => "group.#{bundle_id_prefix}",
  "DC_IDENTIFIER_PREFIX" => bundle_id_prefix
}
identity_settings["DEVELOPMENT_TEAM"] = development_team unless development_team.empty?
project_path = File.join(root, "WukongMind.xcodeproj")
FileUtils.rm_rf(project_path)

project = Xcodeproj::Project.new(project_path)
project.root_object.attributes["LastSwiftUpdateCheck"] = "2660"
project.root_object.attributes["LastUpgradeCheck"] = "2660"
# Localizations: English is the development language; the String Catalogs
# (*.xcstrings) hold Simplified and Traditional Chinese. With more than one
# localization in the bundle, iOS shows Settings › WukongMind › Language.
# See docs/DEVELOPMENT.md#localization.
project.root_object.development_region = "en"
project.root_object.known_regions = %w[en Base zh-Hans zh-Hant]

app_group = project.main_group.new_group("WukongMind", "WukongMind")
test_group = project.main_group.new_group("WukongMindTests", "WukongMindTests")
ui_test_group = project.main_group.new_group(
  "WukongMindUITests",
  "WukongMindUITests"
)
share_group = project.main_group.new_group("WukongMindShare", "WukongMindShare")
widgets_group = project.main_group.new_group("WukongMindWidgets", "WukongMindWidgets")

app_target = project.new_target(:application, "WukongMind", :ios, "17.0")
app_target.product_reference.name = "WukongMind.app"

# Compiled into both the app and the share extension. The recognition sources
# (Sites/Recognition/ and ForumSite.swift) are Foundation-only so the extension
# can tell a supported site from a plain page.
shared_source_names = [
  "AppIdentity.swift",
  "BrandMark.swift",
  "BrandMarkShapes.swift",
  "ForumSite.swift",
  "IncomingLink.swift",
  "SharedPage.swift",
  "Sites/HackerNews/HackerNewsRecognizer.swift"
]
shared_source_prefix = "Sites/Recognition/"
shared_source_references = []

# Compiled into both the app and the widget extension.
widgets_shared_source_names = [
  "BrandMark.swift",
  "BrandMarkShapes.swift",
  "System/EntryPoints.swift",
  "System/EntryWidgetViews.swift"
]
widgets_shared_source_references = []

# Pure-Swift M1/M2 browser agent core compiled directly into WukongMindAgentCoreTests
# (macOS unit test bundle) so ToolRegistry, AgentLoop, and ScriptStore unit tests
# run with no simulator.
agent_core_source_names = [
  "AgentBridge.swift",
  "AppIdentity.swift",
  "BrowserAgent.swift",
  "JSONValue.swift",
  "ProviderModels.swift",
  "ScriptStore.swift",
  "ToolRegistry.swift"
]
agent_core_source_references = []

Dir.glob(File.join(root, "WukongMind", "**", "*.swift")).sort.each do |path|
  relative_path = path.delete_prefix("#{root}/WukongMind/")
  reference = app_group.new_file(relative_path)
  app_target.source_build_phase.add_file_reference(reference)
  if shared_source_names.include?(relative_path) || relative_path.start_with?(shared_source_prefix)
    shared_source_references << reference
  end
  widgets_shared_source_references << reference if widgets_shared_source_names.include?(relative_path)
  if agent_core_source_names.include?(relative_path)
    agent_core_source_references << reference
  end
end

assets = app_group.new_file("Assets.xcassets")
app_target.resources_build_phase.add_file_reference(assets)

# String Catalogs: UI strings, and the Info.plist strings (display name,
# usage descriptions). Kept in sync by scripts/i18n/sync-catalogs.sh.
# AppShortcuts.xcstrings holds the Siri phrases (WukongMind/System/AppIntents.swift);
# it is edited by hand, since the phrases aren't in the compiler's .stringsdata.
%w[Localizable.xcstrings InfoPlist.xcstrings AppShortcuts.xcstrings].each do |name|
  app_target.resources_build_phase.add_file_reference(app_group.new_file(name))
end

# Ad/tracker blocking rules (generated by scripts/adblock/update_rules.sh).
# A folder reference ("blue folder") copies the directory as-is, so the app
# finds it at Bundle.main's ContentBlocking/ subdirectory and chunk files can
# be added or removed without regenerating the project.
content_blocking = app_group.new_reference("ContentBlocking")
content_blocking.last_known_file_type = "folder"
app_target.resources_build_phase.add_file_reference(content_blocking)

# The page script built from the extension's sources (pnpm build:ios-page-actions in Extension/).
page_actions = app_group.new_reference("PageActions")
page_actions.last_known_file_type = "folder"
app_target.resources_build_phase.add_file_reference(page_actions)

# Wukong's clips in the Agent panel (WukongStage.swift), a folder reference for the same reason.
wukong_clips = app_group.new_reference("Wukong")
wukong_clips.last_known_file_type = "folder"
app_target.resources_build_phase.add_file_reference(wukong_clips)
app_group.new_file("Info.plist")
app_group.new_file("WukongMind.entitlements")
# Privacy manifests (declares required-reason APIs such as UserDefaults).
app_privacy = app_group.new_file("PrivacyInfo.xcprivacy")
app_privacy.last_known_file_type = "text.xml"
app_target.resources_build_phase.add_file_reference(app_privacy)

def flag_value(name)
  value = ENV[name].to_s.strip
  return nil if value.empty?
  return true if %w[1 YES yes true].include?(value)
  return false if %w[0 NO no false].include?(value)
  abort "#{name} must be YES or NO (got #{value.inspect})"
end

# Capabilities beyond the base entitlements (empty by default).
#
# - Share extension & App Group: off by default while the WukongMind app group
#   (`group.io.github.kccarlos.wukongmind`) is not yet registered on the Apple
#   Developer portal. Enable with `DC_ENABLE_SHARE_EXTENSION=YES` (which also
#   enables `DC_ENABLE_APP_GROUP=YES` unless overridden).
# - Widgets and controls: in every simulator build. In device builds only with
#   `DC_ENABLE_WIDGETS=YES`, because signing them needs an App ID
#   (`<prefix>.widgets`) and a profile. Without the flag the extension is
#   compiled for a device, but neither signed nor put into the app.
# - CloudKit (iCloud sync): off by default while the WukongMind iCloud
#   container (`iCloud.io.github.kccarlos.wukongmind`) is not yet registered on
#   the Apple Developer portal. Enable with `DC_ENABLE_CLOUDKIT=YES`.
# - Private Cloud Compute: a managed entitlement Apple assigns on request.
#   DC_ENABLE_PCC=YES. See docs/APPLE_INTELLIGENCE.md.
#
# The signing entitlements are composed from WukongMind/WukongMind.entitlements
# plus the enabled capabilities into WukongMind/Generated/WukongMind.entitlements
# (git-ignored). With nothing beyond the base (the committed project), the
# project signs with the committed base file directly.
cloudkit_enabled = flag_value("DC_ENABLE_CLOUDKIT") || false
pcc_enabled = flag_value("DC_ENABLE_PCC") || false
share_extension_enabled = flag_value("DC_ENABLE_SHARE_EXTENSION") || false
widgets_enabled = flag_value("DC_ENABLE_WIDGETS") || false
app_group_override = flag_value("DC_ENABLE_APP_GROUP")
app_group_enabled = app_group_override.nil? ? share_extension_enabled : app_group_override
cloudkit_container = "iCloud.$(DC_IDENTIFIER_PREFIX)"

extra_entitlements = {}
if app_group_enabled
  extra_entitlements["com.apple.security.application-groups"] = ["$(DC_APP_GROUP)"]
end
if cloudkit_enabled
  # "development" here; exporting for TestFlight / the App Store re-signs
  # with the distribution profile, which switches it to "production".
  extra_entitlements["aps-environment"] = "development"
  extra_entitlements["com.apple.developer.icloud-container-identifiers"] = [cloudkit_container]
  # CloudDocuments: the iCloud Drive container where feedback reports land
  # (docs/wukongmind/feedback.md).
  extra_entitlements["com.apple.developer.icloud-services"] = ["CloudKit", "CloudDocuments"]
  extra_entitlements["com.apple.developer.ubiquity-container-identifiers"] = [cloudkit_container]
end
extra_entitlements["com.apple.developer.private-cloud-compute"] = true if pcc_enabled

base_entitlements_path = "WukongMind/WukongMind.entitlements"
generated_entitlements_dir = File.join(root, "WukongMind", "Generated")
FileUtils.rm_rf(generated_entitlements_dir)
app_entitlements_path =
  if extra_entitlements.empty?
    base_entitlements_path
  else
    entitlements = Xcodeproj::Plist.read_from_path(File.join(root, base_entitlements_path))
    entitlements.merge!(extra_entitlements)
    FileUtils.mkdir_p(generated_entitlements_dir)
    Xcodeproj::Plist.write_to_path(entitlements, File.join(generated_entitlements_dir, "WukongMind.entitlements"))
    "WukongMind/Generated/WukongMind.entitlements"
  end

# The app's Info.plist: the committed file, or with CloudKit on a copy in
# WukongMind/Generated/ (git-ignored) that adds NSUbiquitousContainers (so the
# container shows as a "WukongMind" folder in iCloud Drive) and the
# remote-notification background mode for silent CloudKit pushes. The key is
# the literal container ID: Xcode doesn't expand build settings in plist keys.
base_info_plist_path = "WukongMind/Info.plist"
app_info_plist_path =
  if cloudkit_enabled
    info = Xcodeproj::Plist.read_from_path(File.join(root, base_info_plist_path))
    modes = Array(info["UIBackgroundModes"])
    modes << "remote-notification" unless modes.include?("remote-notification")
    info["UIBackgroundModes"] = modes
    info["NSUbiquitousContainers"] = {
      "iCloud.#{bundle_id_prefix}" => {
        "NSUbiquitousContainerIsDocumentScopePublic" => false,
        "NSUbiquitousContainerName" => "WukongMind",
        "NSUbiquitousContainerSupportedFolderLevels" => "Any"
      }
    }
    FileUtils.mkdir_p(generated_entitlements_dir)
    Xcodeproj::Plist.write_to_path(info, File.join(generated_entitlements_dir, "Info.plist"))
    "WukongMind/Generated/Info.plist"
  else
    base_info_plist_path
  end

app_swift_flags = ["$(inherited)"]
app_swift_flags << "-D APP_GROUP_ENABLED" if app_group_enabled
app_swift_flags << "-D SHARE_EXTENSION_ENABLED" if share_extension_enabled
app_swift_flags << "-D CLOUDKIT_ENABLED" if cloudkit_enabled
app_swift_flags << "-D PCC_ENABLED" if pcc_enabled

app_target.build_configurations.each do |configuration|
  settings = configuration.build_settings
  settings["ASSETCATALOG_COMPILER_APPICON_NAME"] = "AppIcon"
  settings["ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME"] = "AccentColor"
  settings["OTHER_SWIFT_FLAGS"] = app_swift_flags.join(" ")
  settings["CODE_SIGN_ENTITLEMENTS"] = app_entitlements_path
  settings["CODE_SIGN_STYLE"] = "Automatic"
  settings["CURRENT_PROJECT_VERSION"] = build_number
  settings.merge!(identity_settings)
  settings["EXCLUDED_SOURCE_FILE_NAMES[sdk=iphoneos*]"] = "WukongMindWidgets.appex" unless widgets_enabled
  settings["GENERATE_INFOPLIST_FILE"] = "NO"
  settings["INFOPLIST_FILE"] = app_info_plist_path
  settings["IPHONEOS_DEPLOYMENT_TARGET"] = "17.0"
  settings["MARKETING_VERSION"] = marketing_version
  settings["PRODUCT_BUNDLE_IDENTIFIER"] = bundle_id_prefix
  settings["PRODUCT_NAME"] = "$(TARGET_NAME)"
  settings["SUPPORTED_PLATFORMS"] = "iphoneos iphonesimulator"
  settings["SUPPORTS_MACCATALYST"] = "NO"
  settings["SWIFT_EMIT_LOC_STRINGS"] = "YES"
  settings["SWIFT_STRICT_CONCURRENCY"] = "minimal"
  settings["SWIFT_VERSION"] = "5.0"
  settings["TARGETED_DEVICE_FAMILY"] = "1,2"
end

share_target = project.new_target(:app_extension, "WukongMindShare", :ios, "17.0")
share_target.product_reference.name = "WukongMindShare.appex"

Dir.glob(File.join(root, "WukongMindShare", "**", "*.swift")).sort.each do |path|
  reference = share_group.new_file(path.delete_prefix("#{root}/WukongMindShare/"))
  share_target.source_build_phase.add_file_reference(reference)
end
shared_source_references.each do |reference|
  share_target.source_build_phase.add_file_reference(reference)
end

Dir.glob(File.join(root, "WukongMindShare", "**", "*.js")).sort.each do |path|
  reference = share_group.new_file(path.delete_prefix("#{root}/WukongMindShare/"))
  share_target.resources_build_phase.add_file_reference(reference)
end
%w[Localizable.xcstrings InfoPlist.xcstrings].each do |name|
  share_target.resources_build_phase.add_file_reference(share_group.new_file(name))
end
share_group.new_file("Info.plist")
share_group.new_file("WukongMindShare.entitlements")
share_privacy = share_group.new_file("PrivacyInfo.xcprivacy")
share_privacy.last_known_file_type = "text.xml"
share_target.resources_build_phase.add_file_reference(share_privacy)

share_swift_flags = ["$(inherited)"]
share_swift_flags << "-D APP_GROUP_ENABLED" if app_group_enabled

share_target.build_configurations.each do |configuration|
  settings = configuration.build_settings
  settings["APPLICATION_EXTENSION_API_ONLY"] = "YES"
  settings["CODE_SIGN_ENTITLEMENTS"] = "WukongMindShare/WukongMindShare.entitlements"
  settings["CODE_SIGN_STYLE"] = "Automatic"
  settings["CURRENT_PROJECT_VERSION"] = build_number
  settings.merge!(identity_settings)
  settings["GENERATE_INFOPLIST_FILE"] = "NO"
  settings["INFOPLIST_FILE"] = "WukongMindShare/Info.plist"
  settings["IPHONEOS_DEPLOYMENT_TARGET"] = "17.0"
  settings["LD_RUNPATH_SEARCH_PATHS"] = [
    "$(inherited)",
    "@executable_path/Frameworks",
    "@executable_path/../../Frameworks"
  ]
  settings["MARKETING_VERSION"] = marketing_version
  settings["OTHER_SWIFT_FLAGS"] = share_swift_flags.join(" ") if app_group_enabled
  settings["PRODUCT_BUNDLE_IDENTIFIER"] = "#{bundle_id_prefix}.share"
  settings["PRODUCT_NAME"] = "$(TARGET_NAME)"
  settings["SKIP_INSTALL"] = "YES"
  settings["SUPPORTED_PLATFORMS"] = "iphoneos iphonesimulator"
  settings["SUPPORTS_MACCATALYST"] = "NO"
  settings["SWIFT_EMIT_LOC_STRINGS"] = "YES"
  settings["SWIFT_STRICT_CONCURRENCY"] = "minimal"
  settings["SWIFT_VERSION"] = "5.0"
  settings["TARGETED_DEVICE_FAMILY"] = "1,2"
end

widgets_target = project.new_target(:app_extension, "WukongMindWidgets", :ios, "17.0")
widgets_target.product_reference.name = "WukongMindWidgets.appex"

Dir.glob(File.join(root, "WukongMindWidgets", "**", "*.swift")).sort.each do |path|
  reference = widgets_group.new_file(path.delete_prefix("#{root}/WukongMindWidgets/"))
  widgets_target.source_build_phase.add_file_reference(reference)
end
widgets_shared_source_references.each do |reference|
  widgets_target.source_build_phase.add_file_reference(reference)
end
widgets_target.resources_build_phase.add_file_reference(widgets_group.new_file("Localizable.xcstrings"))
widgets_group.new_file("Info.plist")
widgets_privacy = widgets_group.new_file("PrivacyInfo.xcprivacy")
widgets_privacy.last_known_file_type = "text.xml"
widgets_target.resources_build_phase.add_file_reference(widgets_privacy)

widgets_target.build_configurations.each do |configuration|
  settings = configuration.build_settings
  settings["APPLICATION_EXTENSION_API_ONLY"] = "YES"
  settings["CODE_SIGNING_ALLOWED[sdk=iphoneos*]"] = "NO" unless widgets_enabled
  settings["CODE_SIGN_STYLE"] = "Automatic"
  settings["CURRENT_PROJECT_VERSION"] = build_number
  settings.merge!(identity_settings)
  settings["GENERATE_INFOPLIST_FILE"] = "NO"
  settings["INFOPLIST_FILE"] = "WukongMindWidgets/Info.plist"
  settings["IPHONEOS_DEPLOYMENT_TARGET"] = "17.0"
  settings["LD_RUNPATH_SEARCH_PATHS"] = [
    "$(inherited)",
    "@executable_path/Frameworks",
    "@executable_path/../../Frameworks"
  ]
  settings["MARKETING_VERSION"] = marketing_version
  settings["OTHER_SWIFT_FLAGS"] = "$(inherited) -D WIDGET_EXTENSION"
  settings["PRODUCT_BUNDLE_IDENTIFIER"] = "#{bundle_id_prefix}.widgets"
  settings["PRODUCT_NAME"] = "$(TARGET_NAME)"
  settings["SKIP_INSTALL"] = "YES"
  settings["SUPPORTED_PLATFORMS"] = "iphoneos iphonesimulator"
  settings["SUPPORTS_MACCATALYST"] = "NO"
  settings["SWIFT_EMIT_LOC_STRINGS"] = "YES"
  settings["SWIFT_STRICT_CONCURRENCY"] = "minimal"
  settings["SWIFT_VERSION"] = "5.0"
  settings["TARGETED_DEVICE_FAMILY"] = "1,2"
end

embed_extensions = app_target.new_copy_files_build_phase("Embed Foundation Extensions")
embed_extensions.dst_subfolder_spec = "13"
embed_extensions.dst_path = ""
embedded_targets = [widgets_target]
embedded_targets << share_target if share_extension_enabled
embedded_targets.each do |target|
  app_target.add_dependency(target)
  embedded = embed_extensions.add_file_reference(target.product_reference, true)
  embedded.settings = { "ATTRIBUTES" => ["RemoveHeadersOnCopy"] }
end

test_target = project.new_target(:unit_test_bundle, "WukongMindTests", :ios, "17.0")
test_target.add_dependency(app_target)

agent_core_test_names = %w[
  AgentLoopTests.swift
  ScriptStoreCoreTests.swift
  ToolRegistryTests.swift
]
agent_core_test_references = []

Dir.glob(File.join(root, "WukongMindTests", "**", "*.swift")).sort.each do |path|
  relative_path = path.delete_prefix("#{root}/WukongMindTests/")
  reference = test_group.new_file(relative_path)
  test_target.source_build_phase.add_file_reference(reference)
  if agent_core_test_names.include?(relative_path)
    agent_core_test_references << reference
  end
end

# Speech fixtures for the voice-activity detector tests.
Dir.glob(File.join(root, "WukongMindTests", "**", "*.wav")).sort.each do |path|
  reference = test_group.new_file(path.delete_prefix("#{root}/WukongMindTests/"))
  test_target.resources_build_phase.add_file_reference(reference)
end

# Pre-P0 data (site-adapter refactor) and local HTML fixtures for AgentBridgeTests.
Dir.glob(File.join(root, "WukongMindTests", "Fixtures", "**", "*.{json,html}")).sort.each do |path|
  reference = test_group.new_file(path.delete_prefix("#{root}/WukongMindTests/"))
  test_target.resources_build_phase.add_file_reference(reference)
end

test_target.build_configurations.each do |configuration|
  settings = configuration.build_settings
  settings["BUNDLE_LOADER"] = "$(TEST_HOST)"
  settings["CODE_SIGN_STYLE"] = "Automatic"
  settings.merge!(identity_settings)
  settings["GENERATE_INFOPLIST_FILE"] = "YES"
  settings["INFOPLIST_KEY_NSPrincipalClass"] = "WebViewTeardown"
  settings["IPHONEOS_DEPLOYMENT_TARGET"] = "17.0"
  settings["PRODUCT_BUNDLE_IDENTIFIER"] = "#{bundle_id_prefix}.tests"
  settings["SWIFT_STRICT_CONCURRENCY"] = "minimal"
  settings["SWIFT_VERSION"] = "5.0"
  settings["TARGETED_DEVICE_FAMILY"] = "1,2"
  settings["TEST_HOST"] = "$(BUILT_PRODUCTS_DIR)/WukongMind.app/WukongMind"
end

# Simulator-free macOS unit test target for ToolRegistry and AgentLoop.
agent_core_test_target = project.new_target(
  :unit_test_bundle,
  "WukongMindAgentCoreTests",
  :osx,
  "14.0"
)
(agent_core_source_references + agent_core_test_references).each do |reference|
  agent_core_test_target.source_build_phase.add_file_reference(reference)
end
agent_core_test_target.build_configurations.each do |configuration|
  settings = configuration.build_settings
  settings["CODE_SIGN_STYLE"] = "Automatic"
  settings.merge!(identity_settings)
  settings["GENERATE_INFOPLIST_FILE"] = "YES"
  settings["MACOSX_DEPLOYMENT_TARGET"] = "14.0"
  settings["PRODUCT_BUNDLE_IDENTIFIER"] = "#{bundle_id_prefix}.agentcoretests"
  settings["SWIFT_STRICT_CONCURRENCY"] = "minimal"
  settings["SWIFT_VERSION"] = "5.0"
end

ui_test_target = project.new_target(
  :ui_test_bundle,
  "WukongMindUITests",
  :ios,
  "17.0"
)
ui_test_target.add_dependency(app_target)

Dir.glob(File.join(root, "WukongMindUITests", "**", "*.swift")).sort.each do |path|
  reference = ui_test_group.new_file(
    path.delete_prefix("#{root}/WukongMindUITests/")
  )
  ui_test_target.source_build_phase.add_file_reference(reference)
end
# The perf run seeds a 100k-page history file with the same generator the unit tests use.
ui_test_target.source_build_phase.add_file_reference(
  ui_test_group.new_file("../WukongMind/HistorySeedGenerator.swift")
)

ui_test_target.build_configurations.each do |configuration|
  settings = configuration.build_settings
  settings["CODE_SIGN_STYLE"] = "Automatic"
  settings.merge!(identity_settings)
  settings["GENERATE_INFOPLIST_FILE"] = "YES"
  settings["IPHONEOS_DEPLOYMENT_TARGET"] = "17.0"
  settings["PRODUCT_BUNDLE_IDENTIFIER"] = "#{bundle_id_prefix}.uitests"
  settings["SWIFT_STRICT_CONCURRENCY"] = "minimal"
  settings["SWIFT_VERSION"] = "5.0"
  settings["TARGETED_DEVICE_FAMILY"] = "1,2"
  settings["TEST_TARGET_NAME"] = "WukongMind"
end

project.build_configurations.each do |configuration|
  settings = configuration.build_settings
  settings["CLANG_ENABLE_MODULES"] = "YES"
  settings["LOCALIZATION_PREFERS_STRING_CATALOGS"] = "YES"
  settings["SWIFT_VERSION"] = "5.0"
end

# Stable object ids, derived from each object's place in the project tree
# (parent path + role + name), so adding or removing a file changes only a few
# lines of project.pbxproj. The gem's own hash also covers a container's
# children, which would renumber every parent group when one file is added;
# containers and proxies are keyed by name instead.
class StableUUIDGenerator < Xcodeproj::Project::UUIDGenerator
  private

  def path_component_for_object(object)
    if object.isa == "PBXTargetDependency"
      "dependency:#{object.target&.name || object.name}"
    elsif object.to_many_attributes.any? || object.isa == "PBXProject"
      name = object.respond_to?(:display_name) ? object.display_name : ""
      "#{object.isa}:#{name}"
    else
      super
    end
  end
end
StableUUIDGenerator.new([project]).generate!
project.save

workspace_path = File.join(project_path, "project.xcworkspace")
FileUtils.mkdir_p(workspace_path)
File.write(
  File.join(workspace_path, "contents.xcworkspacedata"),
  <<~XML
    <?xml version="1.0" encoding="UTF-8"?>
    <Workspace
       version = "1.0">
       <FileRef
          location = "self:">
       </FileRef>
    </Workspace>
  XML
)

scheme = Xcodeproj::XCScheme.new
scheme.add_build_target(app_target)
scheme.add_test_target(test_target)
scheme.add_test_target(ui_test_target)
scheme.set_launch_target(app_target)
# AttributeGraph builds the descriptor it compares Equatable views with on a
# background queue and installs it at the next render pass. Unit tests wait on
# the run loop without rendering, so until then every row reads as changed and
# the layout-count tests fail at random. The app renders every frame, so the
# window there is a frame or two. Synchronous descriptors keep the counts exact.
scheme.test_action.should_use_launch_scheme_args_env = false
scheme.test_action.environment_variables = Xcodeproj::XCScheme::EnvironmentVariables.new([
  { key: "AG_ASYNC_LAYOUTS", value: "0", enabled: true }
])
scheme.save_as(project_path, "WukongMind", true)

agent_core_scheme = Xcodeproj::XCScheme.new
agent_core_scheme.add_build_target(agent_core_test_target, false)
agent_core_scheme.add_test_target(agent_core_test_target)
agent_core_scheme.save_as(project_path, "WukongMindAgentCoreTests", true)

capabilities = []
capabilities << "AppGroup" if app_group_enabled
capabilities << "ShareExtension" if share_extension_enabled
capabilities << "Widgets" if widgets_enabled
capabilities << "CloudKit" if cloudkit_enabled
capabilities << "PCC" if pcc_enabled
puts "Generated #{project_path}"
puts "Capabilities: #{capabilities.empty? ? "none (base entitlements)" : capabilities.join(", ")}; entitlements: #{app_entitlements_path}"
