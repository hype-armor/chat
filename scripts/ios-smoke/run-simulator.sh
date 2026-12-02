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
udid=$(xcrun simctl create 'Chat iOS smoke' com.apple.CoreSimulator.SimDeviceType.iPhone-17 "$runtime")
# Invoked by the EXIT trap.
# shellcheck disable=SC2329
collect() {
  local status=$1
  trap - EXIT
  for test in WorkerSmoke KeychainProbe Composition; do
    if [[ -d "$logs/$test.xcresult" ]]; then
      xcrun xcresulttool export attachments --path "$logs/$test.xcresult" \
        --output-path "$logs/$test-attachments" || true
    fi
  done
  xcrun simctl io "$udid" screenshot "$logs/simulator.png" || true
  xcrun simctl spawn "$udid" log show --last 15m --style compact \
    --predicate 'process == "ChatIOSSmoke" OR subsystem BEGINSWITH "com.apple.WebKit" OR eventMessage CONTAINS "org.hypearmor.chat.iossmoke"' \
    > "$logs/simulator.log" 2>&1 || true
  xcrun simctl shutdown "$udid" || true
  xcrun simctl delete "$udid" || true
  exit "$status"
}
trap 'collect "$?"' EXIT

xcrun simctl boot "$udid"
xcrun simctl bootstatus "$udid" -b 2>&1 | tee "$logs/boot.log"
(cd "$project" && xcodegen generate) 2>&1 | tee "$logs/xcodegen.log"
jobs=$(sysctl -n hw.logicalcpu)
destination="platform=iOS Simulator,id=$udid"

prepare_signed_simulator() {
  local name=$1 build=$2
  shift 2
  local products="$build/Build/Products"
  local app="$products/Debug-iphonesimulator/ChatIOSSmoke.app"
  # Let Xcode choose the identity and generate any simulator entitlements.
  xcodebuild build-for-testing \
    -project "$project/ChatIOSSmoke.xcodeproj" -scheme ChatIOSSmoke -configuration Debug \
    -sdk iphonesimulator -destination "$destination" -derivedDataPath "$build" \
    -jobs "$jobs" CODE_SIGNING_ALLOWED=YES DEVELOPMENT_TEAM= PROVISIONING_PROFILE= \
    PROVISIONING_PROFILE_SPECIFIER= CODE_SIGN_ENTITLEMENTS= \
    "$@" 2>&1 | tee "$logs/$name-build.log" || return $?

  # Check only the new probe build. Do not modify its signature.
  local plans=("$products"/*.xctestrun)
  [[ "${#plans[@]}" -eq 1 && -f "${plans[0]}" && -d "$app" ]] || return 1
  check_probe_plan "${plans[0]}" "$app" || return $?
  xcrun vtool -arch arm64 -show-build "$app/ChatIOSSmoke" | tee "$logs/$name-platform.log" || return $?
  grep -Eq 'platform[[:space:]]+IOSSIMULATOR' "$logs/$name-platform.log" || return $?
  verify_probe_signature "$app" "$name-built" || return $?

  # Remove only the worker app from this disposable simulator before changing its identity.
  if xcrun simctl get_app_container "$udid" org.hypearmor.chat.iossmoke app >/dev/null 2>&1; then
    xcrun simctl uninstall "$udid" org.hypearmor.chat.iossmoke || return $?
  fi
  xcrun simctl install "$udid" "$app" || return $?
  local installed
  installed=$(xcrun simctl get_app_container "$udid" org.hypearmor.chat.iossmoke app) || return $?
  verify_probe_signature "$installed" "$name-installed" || return $?
  cmp "$app/ChatIOSSmoke" "$installed/ChatIOSSmoke" || return $?
  signed_plan=${plans[0]}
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

worker_status=0
run_test WorkerSmoke WorkerSmokeTests/testBundledWorkerRunsWasmMlsSelfTest \
  test -project "$project/ChatIOSSmoke.xcodeproj" -scheme ChatIOSSmoke \
  -sdk iphonesimulator -derivedDataPath "$project/DerivedData" \
  -jobs "$jobs" CODE_SIGNING_ALLOWED=NO || worker_status=$?
probe_status=0
signed_plan=''
prepare_signed_simulator KeychainProbe "$project/KeychainDerivedData" || probe_status=$?
if [[ "$probe_status" -eq 0 ]]; then
  record_direct_launch || printf 'Direct launch diagnostics could not be completed\n' >&2
  # Reuse the inspected app. Do not ask Xcode to rebuild or re-sign it.
  run_test KeychainProbe KeychainProbeTests/testNativeKeychainRelaunchAndTamperRejection \
    test-without-building -xctestrun "$signed_plan" || probe_status=$?
fi

composition_status=0
signed_plan=''
# Neither baseline build contains the fixture or enables its native relay.
if [[ ! -s web/dist-ios-composition/index.html ]]; then
  printf 'Synthetic composition skipped: missing fixture assets\n' >&2
  composition_status=1
elif cp -R web/dist-ios-composition "$project/public/compose"; then
  prepare_signed_simulator Composition "$project/CompositionDerivedData" \
    SWIFT_ACTIVE_COMPILATION_CONDITIONS="\$(inherited) CHAT_SYNTHETIC_COMPOSITION" || composition_status=$?
  if [[ "$composition_status" -eq 0 ]]; then
    run_test Composition CompositionTests/testWorkerStoreUsesNativeSyntheticCipher \
      test-without-building -xctestrun "$signed_plan" || composition_status=$?
  fi
else
  composition_status=1
fi
printf 'Native Keychain probe exit: %s\nFull worker smoke exit: %s\nSynthetic composition exit: %s\n' \
  "$probe_status" "$worker_status" "$composition_status" | tee "$logs/gates.log"
if [[ "$worker_status" -ne 0 ]]; then exit "$worker_status"; fi
if [[ "$probe_status" -ne 0 ]]; then exit "$probe_status"; fi
exit "$composition_status"
