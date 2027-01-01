# CI / CD

Three GitHub Actions workflows live in `.github/workflows/`. The helper scripts
in `scripts/ci/` also run locally.

| Workflow | When | What |
| --- | --- | --- |
| `ci.yml` | Pull requests (pr tier); push to `main`, tags `v*`, nightly, manual (full tier) | Pull requests: lint, project drift, one build and the unit tests. Full tier: also the UI suite and the unsigned Release build |
| `release.yml` | Tags `v*`, or manual (`workflow_dispatch`) | TestFlight upload, unsigned simulator build, and (for tags) GitHub Release |
| `update-filter-lists.yml` | Mondays, or manual | Refreshes the ad-blocking rules and opens a PR ([AD_BLOCKING.md](AD_BLOCKING.md)) |

## `ci.yml`

**Require one check: `CI`.** It is a summary job that needs every other job
and passes when each one passed or was skipped (a docs-only pull request, a
job the tier leaves out), and fails when any failed or was cancelled. The
other check names change with the tier and the shards, so don't require them.
(`main` has no branch protection today; Herdr waits for all checks of a pull
request.)

```mermaid
flowchart LR
  L[lint] --> B[build<br/>build-for-testing]
  D[project-drift] --> B
  C[changes<br/>tier, docs-only] --> B
  B --> T[test matrix<br/>test-without-building]
  C --> R[release-build<br/>full tier]
  L --> R
  D --> R
  T --> S[CI]
  R --> S
```

| Job | Runner | What it does |
| --- | --- | --- |
| `lint` | `ubuntu-latest` | Validates tracked `.plist`, `.entitlements`, and `.xcprivacy` files (`lint-plists.sh`); validates App Store metadata limits and banned terms (`check-appstore-metadata.sh`); ShellChecks `scripts/ci` and `scripts/adblock`; checks `fastlane/Fastfile` syntax; runs the ad-blocking converter tests; runs `actionlint`. |
| `project-drift` | `ubuntu-latest` | Runs `scripts/generate_project.rb` in a temporary copy and fails if the committed `WukongMind.xcodeproj` differs (`check-project-drift.sh`); checks the site-adapter layering boundary (`check-site-layering.sh`). |
| `changes` ("Plan (tier, docs-only)") | `ubuntu-latest` | `scripts/ci/plan.sh`: picks the tier and the test matrix, and sets `code=false` for a pull request that only touches `*.md`, `docs/**`, images or the Chrome extension (`Extension/**`, tested by `extension-ci.yml`). |
| `build` ("Build for testing") | `xcode-27` | `scripts/ci/build-for-testing.sh`: one unsigned `xcodebuild build-for-testing` for the runner's simulator, then zips `Debug-iphonesimulator/` and the `.xctestrun` (about 35 MB) and, uploads them as a three-day artifact named `test-products-<run id>` (no attempt number, so "Re-run failed jobs" finds it). 25 min timeout. |
| `test` (one job per shard) | `xcode-27` | Pull requests run the unit shard only; the full tier adds both UI shards. Downloads and unpacks the products, picks and boots its own simulator (UDIDs differ per runner; the `.xctestrun` isn't tied to one), then `scripts/ci/run-tests.sh <shard>` runs `xcodebuild test-without-building -xctestrun …`. Retries the run once if the test runner never launched ("Lost pending connection"). Prints the raw xcodebuild tail and uploads the `.xcresult` on failure. |
| `release-build` | `xcode-27` | Full tier only. Builds the **Release** configuration for a generic iOS device, unsigned, to catch errors that only show up in Release (for example, code that is only compiled in DEBUG), then runs `scripts/audit-release-binary.sh` (~50 s) on `WukongMind.app` (and any embedded `.appex`) to fail on private frameworks, underscore-prefixed selectors, runtime-swizzling imports, DEBUG-only symbols, or DEBUG launch arguments (and refuses a stripped binary). |
| `ci` ("CI") | `ubuntu-latest` | The summary check above. |

The macOS jobs need `lint`, `project-drift` and `changes`, so a 12-second
drift failure never starts a macOS job.

**Tiers.**

| Trigger | Tier | Test jobs (check names) | macOS jobs |
| --- | --- | --- | --- |
| `pull_request` | `pr` | none | 1 (build) |
| push to `main`, tags `v*`, nightly 07:41 UTC, manual | `full` | "Unit tests", "UI tests (1/2)", "UI tests (2/2)", plus "Release build (device, unsigned)" | 5 (at most 4 at once) |

**A pull request runs lint, project drift and "Build for testing", and no
test job** (the build catches compile errors in the app and both test
bundles). The author runs the whole unit suite on their branch with
`scripts/remote-test.sh` before reporting ready, and `main` runs everything
after the merge. The `test` job is skipped through its `if` (an empty matrix
is an error in GitHub Actions), the products are not uploaded, and `CI` still
passes on the skipped job but fails if the build fails or is cancelled. Run
either tier by hand with
`gh workflow run ci.yml --ref <branch> -f tier=pr` (or `-f tier=full`).

**Shards** are defined in `scripts/ci/run-tests.sh` (print one with
`scripts/ci/run-tests.sh <shard> --print`). Each is a whole test bundle minus a
list of manual tests, so a new or renamed test always runs:

- `unit`: `WukongMindTests` except `UNIT_MANUAL` (suites that measure or
  assert time limits; run them with `scripts/remote-test.sh` on a quiet Mac).
- `ui`: `WukongMindUITests` except `UI_MANUAL` (perf, App Store screenshots,
  live checks with a key). iPad-only tests skip themselves on CI's iPhone.
  CI runs it as `ui-1` (the classes in `UI_1`) and `ui-2` (the rest). The whole
  suite takes 24 minutes on a Grok cloud Mac.

CI doesn't catch a slower history cleanup; the
[release steps](wukongmind/README.md#versions-and-releases) require that test
before a tag. Run `AgentSpeedTests` after changing the scrubbers or what Send
does. What belongs in the UI suite: [DEVELOPMENT.md](DEVELOPMENT.md#ui-tests).

**Concurrency.** A newer push to a pull request cancels its run in progress.
On `main` and tags the running run finishes, and only the newest waiting run
is kept, so a burst of merges ends in one or two full runs, none cut short.

**Docs-only and extension-only pull requests** (`*.md`, `docs/**`, images,
`Extension/**` and `extension-ci.yml` only) skip the macOS jobs through
`changes`; the workflow still starts and `CI` reports success. The extension
is tested by its own workflow, `extension-ci.yml` ("Extension CI").
Not `paths-ignore`: with it no run appears, and Herdr waits and then drops
auto-merge. Pushes to `main` always run in full: a newer run can replace a
waiting one there, and a docs-only push must not stand in for a code push.

**Timings** (GitHub `xcode-27` runners, minutes, from the run's creation to
the last job's end, all green):

| Run | Before (WUKO-125 split) | After (PR tier) |
| --- | --- | --- |
| Whole run | 34.4 (run 43957715364), 32.7 (43950672043) | 23.3, 25.3, 25.5, 22.9, 28.5 (43965192806, 43969487588, 43979411308, 43983192539, 43986614364) |
| Building | in every macOS job, 8-10 each | once, 3-4 |
| Longest job | UI tests 33-34 (timeout 60) | 18-24 (timeout 40) |
| macOS jobs | 3, plus Release build 5-8 | 3 |

The target was about 20 minutes; PR runs land at 23-29, depending on the
runners' speed that hour. Full tier (run
43973737283, a slow-runner hour): build 2.6, Release build 6.6, "Unit tests"
25.3 (timeout 50), "UI tests (1/2)" 30.1 and "UI tests (2/2)" 21.1 (timeout
45), 35 in all. On a normal runner the UI shards take about 12 each.

Where a PR test job's minutes go (about 18-22): 1-2 to set up and download,
1.5 to boot the simulator, then **2.5-5.5 between starting xcodebuild and its
first line**, about 1 more to the first test, and 2-3 for WebKit's first
launch ("GPU process took 166 seconds to launch"). Whatever runs right after
the simulator's first boot crawls while the 3-vCPU runner finishes first-boot
work; the tests themselves are about 9-11 of it, plus retries of flaky tests
(the known `AIViewIntentTests` flake waits out WebKit's launch, fails, and
passes on retry). Booting the simulator during the download was tried: the
download and unzip then took minutes instead. Next step if PRs must get under
20: let the test jobs start with the build and boot their simulator while it
runs (they would wait for the products artifact themselves instead of
`needs: build`), so first-boot work overlaps the build's 3-4 minutes.

**No test retries.** Each test runs once, and one failure fails the job: a
test that passes on a second try hides either a real bug or a bad test. Find
the cause from the uploaded `.xcresult`, fix it, and add the case to
[flaky-tests.md](wukongmind/flaky-tests.md). The only retry is for a runner
that never launched ("Lost pending connection"), when no test has run.

**A job that hits its time limit.** The "Tests that ran" step lists what ended and
the last test that started, and "Last steps of the tests that did not pass" shows
where each one stopped; the raw log is in the `TestResults-…` artifact.
First compare "Image" version in the "Set up job" step. On `xcode-27-arm64`
`20261216.0451.1` a booted simulator keeps the runner overloaded
([runner-images #15553](https://github.com/actions/runner-images/issues/15553)):
"UI tests (1/2)" ran into its 50 minutes on 2026-12-25, while the same commit
passed the same tests on a Grok cloud Mac in 12. That is a machine fault, not a
test result: run the shard with `scripts/check-ios-cloud.sh` instead, and do
not raise the limit. A new simulator starts over 200 system processes there, and
the load average stays above 400 for minutes, then falls by itself (about 100
some 13 minutes after the boot, run 52097126669). So each test job waits after the
boot until the load average is below 40, 18 minutes at most
(`scripts/ci/wait-until-calm.sh`); the 70-minute limit is the former 50 plus
that wait. On a calm image the step passes at once.

**Project drift.** The generator creates random object UUIDs each run, so a
plain `git diff` would always report changes. The check compares the object
graph with UUIDs removed (`xcodeproj-tree.rb`) and the scheme without
`BlueprintIdentifier` lines. It always generates with the defaults (no team,
default bundle IDs, build 1, so no CloudKit and the committed base
entitlements), ignoring `DEVELOPMENT_TEAM`, `BUNDLE_ID_PREFIX`,
`BUILD_NUMBER`, and the `DC_ENABLE_*` variables. To fix a failure,
run `env -u DEVELOPMENT_TEAM ruby scripts/generate_project.rb` (and without
the other variables, and without a `Config/DevelopmentTeam.txt`, which the
check never sees) and commit.

**iCloud sync in CI.** Pull request builds are unsigned and generated without
a team, so CloudKit is off in them: no iCloud entitlement and no
`CLOUDKIT_ENABLED`, and sync reports itself unavailable. That is intended: an
app that calls CloudKit without the entitlement crashes, and unit tests never
touch iCloud. Only the TestFlight job, which regenerates with
`DEVELOPMENT_TEAM`, builds with CloudKit ([SYNC.md](SYNC.md)).

**Simulator.** `pick-simulator.sh` reads `xcrun simctl list -j` and picks an
iPhone on the newest iOS runtime, as `platform=iOS Simulator,id=<UDID>`, so the
job survives device renames. Every macOS job picks its own: a UDID from the
build runner means nothing on a test runner. `SIM_PREFER` and `SIM_EXCLUDE` take
comma-separated device names.

**Optional secrets:** `NVIDIA_API_KEY` runs the live NVIDIA NIM test and
`VERTEX_API_KEY` the live Vertex AI test; without them, those tests are skipped.
They reach only the test step's environment, never the build or the products
artifact, and fork pull requests get neither (the trigger is `pull_request`,
never `pull_request_target`; the token has `contents: read`).

## `release.yml`

```mermaid
flowchart LR
  P[preflight<br/>secrets? team? version] --> S[simulator-build<br/>tags + manual]
  P --> T[testflight<br/>if secrets + team]
  S --> R[github-release<br/>tags only]
  T --> R
```

1. **preflight** (Linux) checks which secrets and variables exist and makes the
   version (`scripts/ci/check-release-version.sh`): `MAJOR.YYMMDD.BUILD`, for
   example `1.261218.138`. The major version is `marketing_version` in
   `scripts/generate_project.rb`, the date is UTC, and the last number is the
   build number. It always goes up, and nobody types it; a tag's name doesn't
   set it.
   The **build number** is `BUILD_NUMBER_BASE` (repo variable, default 100)
   plus `github.run_number`, so it always goes up, as App Store Connect
   requires, and starts above builds uploaded from Xcode.
2. **simulator-build** (tags and manual runs) builds an unsigned Release `.app` for the
   simulator and uploads `WukongMind-simulator.app.zip`.
3. **testflight** (when `OP_SERVICE_ACCOUNT_TOKEN` and `DEVELOPMENT_TEAM` are
   present, and the `testflight` input is on):
   - regenerates the project with `BUILD_NUMBER` and the workflow's signing and
     capability settings (`DEVELOPMENT_TEAM`, `BUNDLE_ID_PREFIX`,
     `DC_ENABLE_PCC`, `DC_ENABLE_CLOUDKIT`, `DC_ENABLE_SHARE_EXTENSION`,
     `DC_ENABLE_APP_GROUP`, `DC_ENABLE_WIDGETS`),
   - installs the API key and distribution certificate (`import-signing.sh`),
     and fetches `PROFILE_APP` via `fetch-profiles.rb` (falling back to
     automatic signing with the API key if no profile with that name exists yet),
   - archives and exports an App Store IPA (`write-export-options.sh`),
   - uploads it with `bundle exec fastlane beta`. With the `TESTFLIGHT_GROUPS`
     variable set (for example `Myself`), it waits for processing and
     distributes the build to those groups with the commit message as "What to
     Test". A distribution error leaves the upload in place and shows as a
     warning, so a build waiting for Beta App Review doesn't fail the run,
   - keeps `WukongMind.ipa` and `WukongMind-dSYMs.zip` as workflow artifacts,
     and deletes the keychain and key files at the end (`cleanup-signing.sh`).
4. **github-release** (tags only) creates a GitHub Release with generated
   notes and attaches the simulator build and, when TestFlight ran, the
   dSYMs. Tags with `-` (for example `v1.3.0-beta.1`) become pre-releases.

With no secrets, the workflow still passes: you get the simulator build and a
GitHub Release, and the signed job is skipped with a notice.

### Cutting a release

No version bump is needed (change `marketing_version` only for a new major
version, then regenerate `WukongMind.xcodeproj`). Pass the history cleanup speed test
([release steps](wukongmind/README.md#versions-and-releases), step 3). Then tag `main` to build, upload to
TestFlight, and publish a GitHub Release (or trigger `workflow_dispatch` for a
manual build):

```sh
git tag v1.8.0 && git push origin v1.8.0   # any new v* name: it names the GitHub Release only

gh workflow run release.yml --ref main -f testflight=true   # manual TestFlight run
```

### Why xcodebuild + fastlane

- **Building** uses plain `xcodebuild` (archive, export). It's the same
  command you run locally, has no extra dependency, and its errors are easy to
  read.
- **Talking to App Store Connect** uses fastlane (`fastlane/Fastfile`):
  `upload_to_testflight` (`fastlane beta`) uploads the signed IPA, optionally
  waits for processing, and distributes the build to `TESTFLIGHT_GROUPS`.

fastlane needs Ruby 3.1 or later. CI installs Ruby 3.3 and the gems from the
`Gemfile` (`bundler-cache`). Locally: install a current Ruby (Homebrew or
rbenv), then `bundle install`. Commit the `Gemfile.lock` that the first
`bundle install` creates.

## Secrets and variables

Add them under **Settings › Secrets and variables › Actions**, or with `gh`
from the repo root:

```sh
R=kccarlos/WuKongMind

# Secret: the only signing secret is a 1Password service account token that
# can read the vault `github`; the jobs load the rest with
# 1password/load-secrets-action. Repository level (see below).
# -n: no trailing newline (with one, every load fails with "(400) structure
# of request was invalid").
op read -n "op://Private/OP service account github-actions/credential" | gh secret set OP_SERVICE_ACCOUNT_TOKEN -R $R

# The 1Password items in vault `github` (every value one line, files base64):
#   app-store-connect-api-key       key_id, issuer_id, p8_base64
#     App Store Connect › Users and Access › Integrations › App Store Connect API
#     › Team Keys, role "App Manager" (or "Admin"); base64 of AuthKey_<id>.p8.
#   apple-distribution              p12_base64, password
#     Apple Distribution certificate + private key, exported from Keychain
#     Access as .p12 (recommended; see below).

# Secrets (optional): live NVIDIA NIM and Vertex AI tests in CI.
gh secret set NVIDIA_API_KEY -R $R
gh secret set VERTEX_API_KEY -R $R

# Variables (not secret).
gh variable set DEVELOPMENT_TEAM -R $R --body 'YOURTEAMID'                          # required for TestFlight
gh variable set BUNDLE_ID_PREFIX -R $R --body 'io.github.kccarlos.wukongmind' # optional (this is the default)
gh variable set DC_ENABLE_PCC    -R $R --body 'YES'   # optional: only once Apple has assigned the PCC entitlement
gh variable set DC_ENABLE_CLOUDKIT -R $R --body 'NO'  # optional: only to ship without iCloud sync (default: on with a team)
```

| Name | Kind | Needed for |
| --- | --- | --- |
| `OP_SERVICE_ACCOUNT_TOKEN` | secret | TestFlight (reads the 1Password items above) |
| `app-store-connect-api-key` | 1Password item | TestFlight |
| `apple-distribution` | 1Password item | TestFlight |
| `NVIDIA_API_KEY` | secret | Optional live test |
| `VERTEX_API_KEY` | secret | Optional live test |
| `DEVELOPMENT_TEAM` | variable | TestFlight |
| `BUNDLE_ID_PREFIX` | variable | Optional, forks |
| `DC_ENABLE_PCC` | variable | Optional, `YES` to build with Private Cloud Compute ([APPLE_INTELLIGENCE.md](APPLE_INTELLIGENCE.md)) |
| `DC_ENABLE_CLOUDKIT` | variable | Optional, `YES` to build with iCloud sync once the container is registered |
| `DC_ENABLE_WIDGETS`, `PROFILE_WIDGETS` | variable | Optional, `YES` and the profile's name: ship the widgets ([below](#widgets)) |
| `BUILD_NUMBER_BASE` | variable | Optional, added to the run number (default 100) |
| `TESTFLIGHT_GROUPS` | variable | Optional, external TestFlight groups (comma-separated) that get every build |
| `CI_MACOS_RUNNER`, `CI_XCODE_APP` | variable | Optional runner override (below) |

Signing notes:

- Signing is **manual** when an active profile named `PROFILE_APP` (default
  `WukongMind App Store`) exists on App Store Connect: `scripts/ci/fetch-profiles.rb`
  downloads it by name through the App Store Connect API (read-only), and the
  archive and export sign with the Apple Distribution identity from
  `apple-distribution`. If no profile with that name exists yet, `release.yml`
  falls back to automatic signing with the App Store Connect API key.
- Create or refresh the profile once, outside CI, when it expires (with the
  distribution certificate) or when the app gains a capability:
  `asc --write profiles create --bundle <bundle id resource> --certificate <distribution certificate id> --name "WukongMind App Store" --profile-type IOS_APP_STORE`,
  then delete or let the old one go invalid so only one active profile has that name.
- `gh secret set NAME` only prompts in an interactive terminal; elsewhere it
  stores whatever arrives on stdin (an empty password makes the p12 import
  fail with "passphrase … not correct").
- Create the app record in App Store Connect before the first upload.
- iCloud sync adds the **iCloud (CloudKit)** and **Push Notifications**
  capabilities and the container `iCloud.<BUNDLE_ID_PREFIX>` to the app's App
  ID. Enable them on the App ID first; profiles made before that are invalid
  for the app afterwards, so regenerate the App Store profile.
- Deploy the CloudKit schema to production before enabling CloudKit in
  TestFlight builds ([SYNC.md](SYNC.md#cloudkit-schema)).
- Each job loads 1Password in up to **three attempts, 30 s apart** (steps
  `op1`..`op3`; the first two may fail without failing the job, and later
  steps read `steps.op1.outputs.X || steps.op2.outputs.X || steps.op3.outputs.X`).
  The 1Password CLI fails intermittently on macOS 27, GitHub's `xcode-27`
  runners included, with `(400) … structure of request was invalid` or
  `error initializing client: (500)`, even with a good token.
- Keep `OP_SERVICE_ACCOUNT_TOKEN` at **repository** level. Preflight has no environment,
  so it can't see environment-only secrets; the upload would always be
  skipped.
- The `testflight` job uses a GitHub Environment named `testflight` (GitHub
  creates it on the first run). Add required reviewers to it (Settings ›
  Environments) if you want to approve each upload.

### Widgets

Simulator builds always have the widget extension. Device builds, so also
TestFlight, leave it out until these exist (App Store Connect team of the app):

1. App ID (Identifiers, type App): `io.github.kccarlos.wukongmind.widgets`,
   explicit, no capabilities. No App Group is needed.
2. Profile (App Store Connect distribution) for that App ID with the same Apple
   Distribution certificate as `PROFILE_APP`, named `WukongMind Widgets App Store`.
3. Repo variable `DC_ENABLE_WIDGETS` = `YES`. `PROFILE_WIDGETS` only for another
   profile name.

With `YES` and no such profile, the release falls back to automatic signing,
which may create the App ID by itself: do 1 and 2 first.

## Runners and cost

Jobs run on the GitHub-hosted **`xcode-27`** image (macOS 27, Xcode 27.2 at
`/Applications/Xcode_27.2.app`). If that image is unavailable, point the jobs
elsewhere without editing YAML:

```sh
gh variable set CI_MACOS_RUNNER -R kccarlos/WuKongMind --body macos-26
gh variable set CI_XCODE_APP    -R kccarlos/WuKongMind --body /Applications/Xcode_26.6.app
```

On 2026-12-26 that fallback no longer compiled the app (run 51991390410): the
code uses FoundationModels types that Xcode 26.6 does not have, such as
`PrivateCloudComputeLanguageModel`. Use another image with Xcode 27 instead.

If the configured Xcode is missing, `select-xcode.sh` falls back to the image
default with a warning.

**Cost.** GitHub-hosted standard runners, macOS included, are free for public
repositories. While the repository is private, Actions minutes are billed
(macOS minutes count about 10x Linux minutes against the included quota), and
runs fail to start if billing is blocked. To keep macOS time low anyway, lint
and drift checks run on Linux, the app is built once per run, pull requests
run only the unit tests and no Release build, docs-only pull requests skip macOS,
and superseded pull request runs are cancelled.

## Running the checks locally

```sh
scripts/ci/lint-plists.sh
scripts/ci/check-project-drift.sh              # needs: gem install xcodeproj
scripts/ci/check-site-layering.sh
shellcheck scripts/ci/*.sh scripts/adblock/*.sh
actionlint
EVENT=pull_request BASE=origin/main scripts/ci/plan.sh   # what CI would run
# Simulator work goes to the Mac mini (DEVELOPMENT.md); locally only when it is unreachable:
DESTINATION=$(scripts/ci/pick-simulator.sh) scripts/ci/build-for-testing.sh
DESTINATION=$(scripts/ci/pick-simulator.sh) scripts/ci/run-tests.sh unit
```

To upload from your Mac instead of CI (with the same environment variables
as the secrets above):

```sh
bundle install
bundle exec fastlane beta ipa:path/to/WukongMind.ipa
```
