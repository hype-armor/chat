# Fail-fast CI

## Entry points and publication

Pull requests run `.github/workflows/ci.yml` directly. The Images workflow calls
that same workflow for the exact pushed `main` or `v*` tag commit. CI therefore
has `pull_request` and `workflow_call` triggers, but no separate push trigger.
Do not add a second main/tag CI run alongside Images.

Images must wait for the complete reusable CI result before registry login,
container builds, or publication. Validation receives only `contents: read`.
Only the image-build job receives `packages: write`. Pull requests cannot invoke
image publication. Existing image tags and the pull-based deployment timer remain
unchanged; see [ADR-0018](adr/0018-pull-based-dev-deployment.md).

Security is a reusable dependency audit within CI. It also runs daily and on
manual dispatch. Its standalone pull-request trigger is unnecessary because CI
already calls it. The GitHub prerelease workflow also requires the audit of
its exact merged commit before it builds or publishes archives.

### Temporary Rust advisory exception for PR validation and main builds

[Issue #295](https://github.com/hype-armor/chat/issues/295) tracks removal of the
`RUSTSEC-2026-0620` exception. Only these workflow runs can use it:

- CI when a PR opens, reopens, or updates.
- Images on a non-deletion push to `main` in `hype-armor/chat`.
- Release when a PR merges into `main` in `hype-armor/chat`.

The lockfile must contain one `curve25519-dalek` entry that matches the known
crates.io 4.1.3 version, source, and checksum. The checkout must select stable
Rust and use unchanged Cargo settings. Legacy override files force the strict
audit. For publication, recipe changes also force the strict audit until review.
The reviewed native and WASM recipes use the lockfile and verify stable Rust
and Cargo before compiling application code. RustSec identifies stable Rust as
a workaround for 4.1.3. The exception does not upgrade the dependency or
establish the status of any previously deployed artifact.

The audit logs the exception and still checks the locked graph with all
features. Every other advisory and policy check stays mandatory. Version-tag
images, daily audits, and manual audits use unchanged `deny.toml`. All routes
return to strict policy on 2027-01-01 UTC. Remove the exception when the
compatible upgrade lands. Publication from `main` can trigger the existing
dev-cluster pull timer; the exception does not change that deployment policy.

GitHub-managed analyses such as the repository's separate CodeQL checks sit
outside this workflow graph. This refactor does not disable or reorder them.
Ordering those checks requires repository security configuration, not a `needs`
edge in this workflow. Do not claim that this graph gates those external checks.

## Issue 2 feature validation

`activity-validation.yml` runs only on pushes to `feat/issue-2-activity`.
It collects the checks that the resource-limited development host cannot complete.
Cheap format, graph, type, and focused unit checks gate an optimized release WASM build.
That build verifies the declaration contract, runs all web units, and builds the PWA.
The WebKit job then runs both activity fixtures on an isolated runner.
The workflow has read-only repository permission. It cannot publish or deploy.
It does not replace the complete PR CI workflow or its required checks.

## Capacitor iOS feasibility smoke

`ios-capacitor-smoke.yml` runs on pushes to `work/ios-build-preflight` only.
It is not a required PR check and does not change the publication graph.
After cheap checks pass, Ubuntu builds the real Rust WASM and web app. The job
uploads only `web/dist/` as `capacitor-ios-web-assets`. The `macos-26` job checks
out `scripts/ios-smoke/` with sparse checkout and downloads the built assets.
This avoids resolving case-distinct web sources on the macOS volume.
`scripts/ios-smoke/` runs separate worker and native Keychain UI tests. The
ordinary worker app bundles the web output and starts on `capacitor://localhost`.
It does not use a server, account, or signing secret. Two fresh ARM64 simulators
run the same ordinary worker test with the same assets and persistent store.
One build disables Xcode signing. The other uses Xcode's default simulator
signing and no team or profile. The script compares the built and installed
web asset hashes and records WebKit master-key errors for each arm.

The test opens the existing Diagnostics screen. It requires the worker to
report a Rust core version and a passing synthetic MLS self-test from WASM.
The smoke build also runs a synthetic MLS probe after WASM loads but before
secure storage opens. If startup fails, Diagnostics reports the probe result,
the failing stage, and a safe error name. A probe pass does not replace the
full worker test. The `capacitor-ios-smoke` artifact retains simulator logs,
the XCTest result bundle, and screenshots when available.
This test does not establish iPhone storage, background, push, or call behavior.
A successful run does not select an architecture or authorize distribution.

The separate native Keychain probe tests a possible alternative to storing the
web `CryptoKey` in IndexedDB. It never starts Capacitor or exposes a JavaScript
bridge. A unique synthetic run uses a 256-bit CryptoKit AES-GCM key stored as a
probe-specific Keychain item with `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`.
The app container holds only the sealed test payload. The probe checks decryption
before termination and after relaunch. It rejects a modified ciphertext with the
original authentication tag. It reports safe stage names and numeric Keychain statuses,
not key bytes or payload data. The disposable simulator contains the test state;
the probe also attempts to remove its own item and file after verification.

The unsigned probe returned `errSecMissingEntitlement`. A manually signed app
with a synthetic application identifier installed but did not launch. This
comparison lets Xcode select its default signing identity for a separate ARM64
simulator build. It requests no custom entitlements, Keychain groups, team,
credentials, or provisioning profile. The script verifies the simulator SDK and
XCTest plan and records the built and installed signatures and entitlements.
`test-without-building` runs the inspected build. The full worker test still
uses its own unsigned build.

The threat under test is modification of the sealed file, not a compromised
app process, runner, or device. The key is available in native process memory
while in use. The simulator does not establish device enforcement, hardware
backing, entitlement or access-group behavior on a signed device build, or recovery
after lock, reboot, or reinstall. The native probe and the full worker test
have separate XCTest results. A Keychain pass cannot pass the full worker test.

A separate persistence test runs after startup passes in either ordinary arm.
It starts the real worker, terminates the app, and launches a bundled fixture
at the same origin with the same data store. The fixture worker checks the
existing IndexedDB key is non-extractable before opening stock `SecureStore`.
It commits and reads an encrypted synthetic record, then checks decryption
after confirmed termination and relaunch. The fixture reports only fixed labels.
It does not call a native cipher or change web production assets. A failed
startup or missing fixture leaves persistence `not-run`, not passed.

The synthetic composition gate is a third XCTest with a separate result. It
builds a dedicated Vite entry, starts the real engine and WASM/MLS in a worker,
and uses the real `SecureStore` with a separate IndexedDB database. This worker
has no app command router or account inputs. The native simulator build adds a
page relay that permits only fixed public fixture bytes and record names. It
checks the view, main frame, origin, URL and navigation state before dispatch.
The relay does not authenticate the worker or protect plaintext from same-page
code. It must not handle real chat data. No key bytes cross the relay.

The native fixture uses a run-specific Keychain item and AES-GCM. Its authenticated
data binds the format version, store, record name and key generation. XCTest
requires a committed record, process termination, readback on a fresh launch,
tamper and record-substitution rejection, and missing-key failure with no
replacement or fallback. It also probes revocation after a denied navigation.
This does not establish rollback protection. The ordinary web bundle and both ordinary
simulator builds do not include the synthetic native composition assets. The native relay requires both the
simulator build flag and an explicit launch mode. None of these results authorize
production storage changes, device signing, or distribution.

## Stages

1. **Cheap validation:** dependency audit, Rust formatting, workflow graph tests,
   shell/build controls, Helm validation, full TypeScript checks, and focused pure
   unit tests. These jobs do not compile the application, start databases, or
   install browsers.
2. **Compilation-based validation:** both existing Clippy commands and focused
   Rust library tests. Clippy requires compilation, so all cheap checks gate it.
3. **Verified web build:** generate real WASM bindings, reject declaration drift,
   repeat full typechecking, run the complete web unit suite, and build the web app.
4. **Integration:** run the complete Rust workspace suite with isolated test
   databases. PostgreSQL starts only after the previous stages pass.
5. **Browsers:** after integration succeeds, build the test server and echo bot,
   install Chromium/Firefox/WebKit, run the UI fixtures, and then run the real
   server-backed tests with PostgreSQL and LiveKit.
6. **Publication:** on main/tag pushes only, Images builds and publishes after
   every required CI stage succeeds. No CI job invokes the live deployment script.

The final `rust` and `web` jobs preserve the existing required-check names.
They run even when prerequisite tests fail or skip, and report success only when
their test job succeeds. Do not soften required checks with `continue-on-error`.

The verified web artifact contains public build outputs and the real generated
WASM package. Browser jobs restore it under `web/`. Test binaries build locally
in their runner, so artifact downloads cannot lose executable permissions.

## Early typechecking without a WASM build

The web worker imports generated Rust bindings. A clean checkout has no generated
runtime, so early TypeScript checks use the authentic generated declaration at:

```text
scripts/ci/wasm-types/chat_core.d.ts
```

This is a type contract, not a JavaScript implementation or a cryptographic mock.
The early focused unit set does not import the generated runtime. It includes
pure deletion-binding rules, own-device synchronization parsing, missed-call
preview rules, and cached UI redaction tests. The workflow graph tests require these focused deletion checks.
Later CI builds
the real WASM package, compares its declaration byte-for-byte with this contract,
and runs the full unit suite without exclusions. Do not replace those later
checks with the early focused set.

For a clean local checkout only:

```sh
test ! -e web/src/core/pkg &&
mkdir -p web/src/core/pkg &&
cp scripts/ci/wasm-types/chat_core.d.ts web/src/core/pkg/
pnpm typecheck
```

The declaration alone cannot run the application or native-dependent unit tests.
Run `scripts/build-wasm.sh` before those tests.

When Rust exports or the pinned wasm-bindgen version change, regenerate rather
than hand-edit the contract:

```sh
scripts/build-wasm.sh &&
cp web/src/core/pkg/chat_core.d.ts scripts/ci/wasm-types/chat_core.d.ts
```

Review the generated API change with its Rust source change. The build uses the
CLI version selected by `scripts/wasm-bindgen-version.sh` from `Cargo.lock`.

## Local checks

Run formatting, configured lint, type checks, and focused unit tests before each
push. Use `actionlint` for workflow syntax and expressions, and run:

```sh
python3 scripts/test-ci-graph.py
git diff --check
```

The graph tests require Python 3.11 or later and PyYAML (CI pins `6.0.3`). They
include negative controls for broken gates, early expensive work, skipped checks,
publication permissions, the temporary audit policy, artifact paths, browser
coverage, and declaration drift verification. They do
not replace GitHub's workflow execution or integration/browser tests.

Do not run deployment scripts, publish images, or change running services to
validate this CI refactor locally.
