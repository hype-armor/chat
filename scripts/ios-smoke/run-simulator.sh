#!/usr/bin/env bash
# Run only on an Apple Silicon macOS runner with Xcode and XcodeGen.
set -euo pipefail
cd "$(dirname "$0")/../.."

[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]]
: "${RUNNER_TEMP:?Set RUNNER_TEMP to an absolute scratch directory}"
logs="$RUNNER_TEMP/chat-ios-smoke"
mkdir -p "$logs"
project=$(mktemp -d "$RUNNER_TEMP/chat-ios-smoke-project.XXXXXX")
cp scripts/ios-smoke/{project.yml,capacitor.config.json,AppDelegate.swift,WorkerSmokeTests.swift,KeychainProbe.swift,KeychainProbeTests.swift,Composition.swift,CompositionTests.swift} "$project/"
test -s web/dist/index.html
find web/dist -name '*.wasm' -type f -print | grep '\.wasm$'
cp -R web/dist "$project/public"
persistence_assets=no
if [[ -s web/dist-ios-worker-persistence/index.html ]]; then
  cp -R web/dist-ios-worker-persistence "$project/public/worker-persistence"
  persistence_assets=yes
fi

xcodebuild -version | tee "$logs/xcode-version.log"
xcrun simctl list --json runtimes > "$logs/runtimes.json"
runtime=$(python3 - "$logs/runtimes.json" <<'PY'
import json
import sys

with open(sys.argv[1]) as data:
    runtimes = [r for r in json.load(data)['runtimes']
                if r['isAvailable'] and r['identifier'].startswith('com.apple.CoreSimulator.SimRuntime.iOS-')]
if not runtimes:
    sys.exit('No available iOS simulator runtime')
print(max(runtimes, key=lambda r: tuple(map(int, r['version'].split('.'))))['identifier'])
PY
)
unsigned_udid=''
signed_udid=''
# Invoked by the EXIT trap.
# shellcheck disable=SC2329
collect() {
  local status=$1
  trap - EXIT
  for test in WorkerSmoke SignedWorkerSmoke WorkerPersistence SignedWorkerPersistence KeychainProbe Composition; do
    if [[ -d "$logs/$test.xcresult" ]]; then
      xcrun xcresulttool export attachments --path "$logs/$test.xcresult" \
        --output-path "$logs/$test-attachments" || true
    fi
  done
  if [[ -n "$signed_udid" ]]; then
    xcrun simctl io "$signed_udid" screenshot "$logs/simulator.png" || true
    xcrun simctl spawn "$signed_udid" log show --last 15m --style compact \
      --predicate 'process == "ChatIOSSmoke" OR subsystem BEGINSWITH "com.apple.WebKit"' \
      > "$logs/simulator.log" 2>&1 || true
  fi
  local id
  for id in "$unsigned_udid" "$signed_udid"; do
    [[ -n "$id" ]] || continue
    xcrun simctl shutdown "$id" || true
    xcrun simctl delete "$id" || true
  done
  exit "$status"
}
trap 'collect "$?"' EXIT

(cd "$project" && xcodegen generate) 2>&1 | tee "$logs/xcodegen.log"
jobs=$(sysctl -n hw.logicalcpu)

boot_simulator() {
  xcrun simctl boot "$udid" || return $?
  xcrun simctl bootstatus "$udid" -b 2>&1 | tee "$logs/$1-boot.log"
}

prepare_simulator_build() {
  local name=$1 build=$2 signing=$3
  shift 3
  local products="$build/Build/Products"
  local app="$products/Debug-iphonesimulator/ChatIOSSmoke.app"
  # When signing is allowed, let Xcode choose the simulator identity and entitlements.
  xcodebuild build-for-testing \
    -project "$project/ChatIOSSmoke.xcodeproj" -scheme ChatIOSSmoke -configuration Debug \
    -sdk iphonesimulator -destination "$destination" -derivedDataPath "$build" \
    -jobs "$jobs" CODE_SIGNING_ALLOWED="$signing" DEVELOPMENT_TEAM= PROVISIONING_PROFILE= \
    PROVISIONING_PROFILE_SPECIFIER= CODE_SIGN_ENTITLEMENTS= \
    "$@" 2>&1 | tee "$logs/$name-build.log" || return $?

  # Check only the new probe build. Do not modify its signature.
  local plans=("$products"/*.xctestrun)
  [[ "${#plans[@]}" -eq 1 && -f "${plans[0]}" && -d "$app" ]] || return 1
  check_probe_plan "${plans[0]}" "$app" || return $?
  xcrun vtool -arch arm64 -show-build "$app/ChatIOSSmoke" | tee "$logs/$name-platform.log" || return $?
  grep -Eq 'platform[[:space:]]+IOSSIMULATOR' "$logs/$name-platform.log" || return $?
  if [[ "$signing" == YES ]]; then
    verify_probe_signature "$app" "$name-built" || return $?
  else
    record_entitlements "$name-built-signature" codesign --display --verbose=4 "$app" || return $?
  fi
  hash_public_assets "$app/public" > "$logs/$name-web-assets.sha256" || return $?

  # Remove only the prior test app from this disposable simulator before installation.
  if xcrun simctl get_app_container "$udid" org.hypearmor.chat.iossmoke app >/dev/null 2>&1; then
    xcrun simctl uninstall "$udid" org.hypearmor.chat.iossmoke || return $?
  fi
  xcrun simctl install "$udid" "$app" || return $?
  local installed
  installed=$(xcrun simctl get_app_container "$udid" org.hypearmor.chat.iossmoke app) || return $?
  if [[ "$signing" == YES ]]; then
    verify_probe_signature "$installed" "$name-installed" || return $?
  else
    record_entitlements "$name-installed-signature" codesign --display --verbose=4 "$installed" || return $?
  fi
  cmp "$app/ChatIOSSmoke" "$installed/ChatIOSSmoke" || return $?
  hash_public_assets "$installed/public" > "$logs/$name-installed-web-assets.sha256" || return $?
  cmp "$logs/$name-web-assets.sha256" "$logs/$name-installed-web-assets.sha256" || return $?
  test_plan=${plans[0]}
}

hash_public_assets() {
  python3 - "$1" <<'PY'
import hashlib
import pathlib
import sys

root = pathlib.Path(sys.argv[1])
if not (root / 'index.html').is_file():
    sys.exit('The inspected app must contain bundled assets')
for file in sorted(path for path in root.rglob('*') if path.is_file()):
    print(hashlib.sha256(file.read_bytes()).hexdigest(), file.relative_to(root))
PY
}

record_worker_keychain_errors() {
  xcrun simctl spawn "$udid" log show --last 15m --style compact \
    --predicate 'process == "ChatIOSSmoke" AND eventMessage CONTAINS "WebCrypto master key"' \
    > "$logs/$1-webcrypto-keychain.log" 2>&1 || true
  xcrun simctl spawn "$udid" log show --last 15m --style compact \
    --predicate 'process == "ChatIOSSmoke" OR subsystem BEGINSWITH "com.apple.WebKit"' \
    > "$logs/$1-webkit.log" 2>&1 || true
}

record_direct_launch() {
  # Check whether Simulator accepts a native-only launch. XCTest checks readiness.
  # No run ID is supplied, so this launch cannot create Keychain state.
  local launch_status=0 terminate_status=0
  xcrun simctl launch "$udid" org.hypearmor.chat.iossmoke --chat-keychain-probe \
    > "$logs/KeychainProbe-direct-launch.log" 2>&1 || launch_status=$?
  printf 'Direct simulator launch exit: %s\n' "$launch_status" | tee -a "$logs/KeychainProbe-direct-launch.log" || return $?
  if [[ "$launch_status" -eq 0 ]]; then
    xcrun simctl terminate "$udid" org.hypearmor.chat.iossmoke \
      >> "$logs/KeychainProbe-direct-launch.log" 2>&1 || terminate_status=$?
    printf 'Direct simulator termination exit: %s\n' "$terminate_status" >> "$logs/KeychainProbe-direct-launch.log"
  fi
  xcrun simctl spawn "$udid" log show --last 1m --style compact \
    --predicate 'process == "ChatIOSSmoke" OR eventMessage CONTAINS "org.hypearmor.chat.iossmoke"' \
    > "$logs/KeychainProbe-direct-launch-system.log" 2>&1 || true
}

verify_probe_signature() {
  local app=$1 name=$2
  [[ -d "$app" && ! -e "$app/embedded.mobileprovision" && ! -e "$app/embedded.provisionprofile" ]] || return 1
  codesign --verify --strict "$app" || return $?
  codesign --display --verbose=4 "$app" > "$logs/$name-signature.log" 2>&1 || return $?
  grep -qx 'Signature=adhoc' "$logs/$name-signature.log" || return $?
  grep -qx 'TeamIdentifier=not set' "$logs/$name-signature.log" || return $?
  record_entitlements "$name-signature-entitlements" codesign --display --entitlements :- "$app"
  # Xcode can put simulator entitlements in Mach-O sections, not the signature.
  local section
  for section in __entitlements __ents_der; do
    record_entitlements "$name-$section" xcrun otool -arch arm64 -X -s __TEXT "$section" "$app/ChatIOSSmoke"
  done
}

record_entitlements() {
  local name=$1 status=0 output
  shift
  output="$logs/$name.data"
  "$@" > "$output" 2> "$logs/$name.stderr" || status=$?
  if [[ "$status" -ne 0 ]]; then
    printf 'unreadable (exit %s)\n' "$status"
  elif [[ -s "$output" ]]; then
    printf 'present\n'
  else
    printf 'absent (no output)\n'
  fi > "$logs/$name.status"
}

check_probe_plan() {
  python3 - "$1" "$2" <<'PY'
import pathlib
import plistlib
import sys

plan, app = map(pathlib.Path, sys.argv[1:])
with (app / 'Info.plist').open('rb') as file:
    info = plistlib.load(file)
if (info.get('CFBundleIdentifier'), info.get('DTPlatformName')) != ('org.hypearmor.chat.iossmoke', 'iphonesimulator'):
    sys.exit('The Keychain probe must use the smoke app and iOS Simulator SDK')
with plan.open('rb') as file:
    content = plistlib.load(file)

def app_paths(tree):
    if isinstance(tree, dict):
        if 'UITargetAppPath' in tree:
            yield tree['UITargetAppPath']
        for value in tree.values():
            yield from app_paths(value)
    elif isinstance(tree, list):
        for value in tree:
            yield from app_paths(value)

apps = {pathlib.Path(path.replace('__TESTROOT__', str(plan.parent))).resolve()
        for path in app_paths(content)}
if apps != {app.resolve()}:
    sys.exit('The XCTest plan does not select the isolated Keychain probe app')
PY
}

run_test() {
  local name=$1 selector=$2 status=0
  shift 2
  local result="$logs/$name.xcresult" summary="$logs/$name-summary.json"
  if [[ -e "$result" || -e "$summary" ]]; then
    printf 'Refusing stale test evidence for %s\n' "$name" >&2
    return 1
  fi
  xcodebuild "$@" \
    -destination "$destination" -resultBundlePath "$result" \
    -parallel-testing-enabled NO \
    -test-timeouts-enabled YES -default-test-execution-time-allowance 180 \
    -maximum-test-execution-time-allowance 240 \
    -only-testing:"ChatIOSSmokeTests/$selector" 2>&1 | tee "$logs/$name.log" || status=$?
  if [[ ! -d "$result" ]]; then
    printf 'No fresh result bundle for %s\n' "$name" >&2
    if [[ "$status" -eq 0 ]]; then status=1; fi
    return "$status"
  fi
  xcrun xcresulttool get test-results summary --path "$result" > "$summary" \
    || { if [[ "$status" -eq 0 ]]; then status=1; fi; }
  if [[ "$status" -ne 0 ]]; then return "$status"; fi

  # xcodebuild may exit successfully with no matching tests. Require 1 real pass.
  python3 - "$summary" <<'PY'
import json
import sys

with open(sys.argv[1]) as data:
    result = json.load(data)
if (result['totalTestCount'], result['passedTests'], result['failedTests'], result['skippedTests']) != (1, 1, 0, 0):
    sys.exit('Expected exactly one passing test, with no failures or skips')
PY
}

compare_worker_arm() {
  local smoke=$1 persistence=$2 signing=$3 build=$4 installed
  local app="$build/Build/Products/Debug-iphonesimulator/ChatIOSSmoke.app"
  build_status=0
  startup_status=not-run
  persistence_status=not-run
  installed_status=not-run
  test_plan=''
  boot_simulator "$smoke" || build_status=$?
  if [[ "$build_status" -eq 0 ]]; then
    prepare_simulator_build "$smoke" "$build" "$signing" || build_status=$?
  fi
  if [[ "$build_status" -eq 0 ]]; then
    startup_status=0
    run_test "$smoke" WorkerSmokeTests/testBundledWorkerRunsWasmMlsSelfTest \
      test-without-building -xctestrun "$test_plan" || startup_status=$?
  fi
  if [[ "$startup_status" == 0 && "$persistence_assets" == yes ]]; then
    persistence_status=0
    run_test "$persistence" WorkerSmokeTests/testWorkerOwnedStorageAcrossRelaunch \
      test-without-building -xctestrun "$test_plan" || persistence_status=$?
  fi
  if [[ "$build_status" -eq 0 ]]; then
    installed_status=1
    if installed=$(xcrun simctl get_app_container "$udid" org.hypearmor.chat.iossmoke app) &&
       cmp "$app/ChatIOSSmoke" "$installed/ChatIOSSmoke" &&
       hash_public_assets "$installed/public" > "$logs/$smoke-post-test-web-assets.sha256" &&
       cmp "$logs/$smoke-web-assets.sha256" "$logs/$smoke-post-test-web-assets.sha256"; then
      installed_status=0
    fi
  fi
  record_worker_keychain_errors "$smoke"
  printf '%s build/install: %s\n%s startup: %s\n%s persistence: %s\n%s post-test app parity: %s\n' \
    "$smoke" "$build_status" "$smoke" "$startup_status" "$smoke" "$persistence_status" \
    "$smoke" "$installed_status" | tee -a "$logs/gates.log"
}

: > "$logs/gates.log"
printf 'Worker persistence assets: %s\n' "$persistence_assets" | tee -a "$logs/gates.log"
unsigned_udid=$(xcrun simctl create 'Chat unsigned worker' com.apple.CoreSimulator.SimDeviceType.iPhone-17 "$runtime")
signed_udid=$(xcrun simctl create 'Chat signed worker' com.apple.CoreSimulator.SimDeviceType.iPhone-17 "$runtime")
[[ -n "$unsigned_udid" && -n "$signed_udid" && "$unsigned_udid" != "$signed_udid" ]]
printf 'Runtime: %s\nUnsigned simulator: %s\nSigned simulator: %s\n' "$runtime" "$unsigned_udid" "$signed_udid" > "$logs/worker-destinations.log"

udid=$unsigned_udid
destination="platform=iOS Simulator,id=$udid"
compare_worker_arm WorkerSmoke WorkerPersistence NO "$project/UnsignedDerivedData"
unsigned_build=$build_status
unsigned_startup=$startup_status
unsigned_persistence=$persistence_status
unsigned_installed=$installed_status
xcrun simctl shutdown "$udid" || true

udid=$signed_udid
destination="platform=iOS Simulator,id=$udid"
compare_worker_arm SignedWorkerSmoke SignedWorkerPersistence YES "$project/SignedDerivedData"
signed_build=$build_status
signed_startup=$startup_status
signed_persistence=$persistence_status
signed_installed=$installed_status
asset_parity=not-run
if [[ "$unsigned_build" -eq 0 && "$signed_build" -eq 0 ]]; then
  asset_parity=0
  cmp "$logs/WorkerSmoke-web-assets.sha256" "$logs/SignedWorkerSmoke-web-assets.sha256" || asset_parity=$?
fi
printf 'Worker web asset parity: %s\n' "$asset_parity" | tee -a "$logs/gates.log"

# Run the separate probes only after the ordinary comparison. Neither can pass it.
probe_status=not-run
composition_status=not-run
if [[ "$signed_build" -eq 0 ]]; then
  record_direct_launch || printf 'Direct launch diagnostics could not be completed\n' >&2
  probe_status=0
  run_test KeychainProbe KeychainProbeTests/testNativeKeychainRelaunchAndTamperRejection \
    test-without-building -xctestrun "$test_plan" || probe_status=$?
  if [[ -s web/dist-ios-composition/index.html ]] && cp -R web/dist-ios-composition "$project/public/compose"; then
    composition_status=0
    prepare_simulator_build Composition "$project/CompositionDerivedData" YES \
      SWIFT_ACTIVE_COMPILATION_CONDITIONS="\$(inherited) CHAT_SYNTHETIC_COMPOSITION" || composition_status=$?
    if [[ "$composition_status" -eq 0 ]]; then
      run_test Composition CompositionTests/testWorkerStoreUsesNativeSyntheticCipher \
        test-without-building -xctestrun "$test_plan" || composition_status=$?
    fi
  fi
fi
printf 'Native Keychain probe: %s\nSynthetic composition: %s\n' \
  "$probe_status" "$composition_status" | tee -a "$logs/gates.log"
for status in "$unsigned_startup" "$signed_startup" "$unsigned_persistence" "$signed_persistence" \
  "$unsigned_installed" "$signed_installed" "$asset_parity" "$probe_status" "$composition_status"; do
  if [[ "$status" != 0 ]]; then exit 1; fi
done
