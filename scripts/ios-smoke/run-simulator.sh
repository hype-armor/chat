#!/usr/bin/env bash
# Run only on an Apple Silicon macOS runner with Xcode and XcodeGen.
set -euo pipefail
cd "$(dirname "$0")/../.."

[[ "$(uname -m)" == arm64 ]]
: "${RUNNER_TEMP:?Set RUNNER_TEMP to an absolute scratch directory}"
logs="$RUNNER_TEMP/chat-ios-smoke"
mkdir -p "$logs"
project=$(mktemp -d "$RUNNER_TEMP/chat-ios-smoke-project.XXXXXX")
cp scripts/ios-smoke/{project.yml,capacitor.config.json,AppDelegate.swift,WorkerSmokeTests.swift,KeychainProbe.swift,KeychainProbeTests.swift} "$project/"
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
  for test in WorkerSmoke KeychainProbe; do
    if [[ -d "$logs/$test.xcresult" ]]; then
      xcrun xcresulttool export attachments --path "$logs/$test.xcresult" \
        --output-path "$logs/$test-attachments" || true
    fi
  done
  xcrun simctl io "$udid" screenshot "$logs/simulator.png" || true
  xcrun simctl spawn "$udid" log show --last 15m --style compact \
    --predicate 'process == "ChatIOSSmoke" OR subsystem BEGINSWITH "com.apple.WebKit"' \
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
run_test() {
  local name=$1 selector=$2 status=0
  local result="$logs/$name.xcresult" summary="$logs/$name-summary.json"
  if [[ -e "$result" || -e "$summary" ]]; then
    printf 'Refusing stale test evidence for %s\n' "$name" >&2
    return 1
  fi
  xcodebuild test \
    -project "$project/ChatIOSSmoke.xcodeproj" -scheme ChatIOSSmoke \
    -destination "platform=iOS Simulator,id=$udid" \
    -derivedDataPath "$project/DerivedData" \
    -resultBundlePath "$result" \
    -jobs "$jobs" -parallel-testing-enabled NO \
    -test-timeouts-enabled YES -default-test-execution-time-allowance 180 \
    -maximum-test-execution-time-allowance 240 \
    -only-testing:"ChatIOSSmokeTests/$selector" \
    CODE_SIGNING_ALLOWED=NO 2>&1 | tee "$logs/$name.log" || status=$?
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
run_test WorkerSmoke WorkerSmokeTests/testBundledWorkerRunsWasmMlsSelfTest || worker_status=$?
probe_status=0
run_test KeychainProbe KeychainProbeTests/testNativeKeychainRelaunchAndTamperRejection || probe_status=$?
printf 'Native Keychain probe exit: %s\nFull worker smoke exit: %s\n' "$probe_status" "$worker_status" | tee "$logs/gates.log"
if [[ "$worker_status" -ne 0 ]]; then exit "$worker_status"; fi
exit "$probe_status"
