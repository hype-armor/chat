#!/usr/bin/env bash
# Run only on an Apple Silicon macOS runner with Xcode and XcodeGen.
set -euo pipefail
cd "$(dirname "$0")/../.."

[[ "$(uname -m)" == arm64 ]]
: "${RUNNER_TEMP:?Set RUNNER_TEMP to an absolute scratch directory}"
logs="$RUNNER_TEMP/chat-ios-smoke"
mkdir -p "$logs"
project=$(mktemp -d "$RUNNER_TEMP/chat-ios-smoke-project.XXXXXX")
cp scripts/ios-smoke/{project.yml,capacitor.config.json,AppDelegate.swift,WorkerSmokeTests.swift} "$project/"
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
collect() {
  status=$?
  trap - EXIT
  if [[ -d "$logs/WorkerSmoke.xcresult" ]]; then
    xcrun xcresulttool export attachments --path "$logs/WorkerSmoke.xcresult" \
      --output-path "$logs/attachments" || true
  fi
  xcrun simctl io "$udid" screenshot "$logs/simulator.png" || true
  xcrun simctl spawn "$udid" log show --last 15m --style compact \
    --predicate 'process == "ChatIOSSmoke" OR subsystem BEGINSWITH "com.apple.WebKit"' \
    > "$logs/simulator.log" 2>&1 || true
  xcrun simctl shutdown "$udid" || true
  xcrun simctl delete "$udid" || true
  exit "$status"
}
trap collect EXIT

xcrun simctl boot "$udid"
xcrun simctl bootstatus "$udid" -b 2>&1 | tee "$logs/boot.log"
(cd "$project" && xcodegen generate) 2>&1 | tee "$logs/xcodegen.log"
xcodebuild test \
  -project "$project/ChatIOSSmoke.xcodeproj" -scheme ChatIOSSmoke \
  -destination "platform=iOS Simulator,id=$udid" \
  -derivedDataPath "$project/DerivedData" \
  -resultBundlePath "$logs/WorkerSmoke.xcresult" \
  -jobs "$(sysctl -n hw.logicalcpu)" -parallel-testing-enabled NO \
  -only-testing:ChatIOSSmokeTests/WorkerSmokeTests/testBundledWorkerRunsWasmMlsSelfTest \
  CODE_SIGNING_ALLOWED=NO 2>&1 | tee "$logs/xcodebuild.log"

# xcodebuild may exit successfully with no matching tests. Require 1 real pass.
xcrun xcresulttool get test-results summary --path "$logs/WorkerSmoke.xcresult" > "$logs/test-summary.json"
python3 - "$logs/test-summary.json" <<'PY'
import json
import sys

with open(sys.argv[1]) as data:
    result = json.load(data)
if (result['totalTestCount'], result['passedTests'], result['failedTests'], result['skippedTests']) != (1, 1, 0, 0):
    sys.exit('Expected exactly one passing iOS worker smoke test, with no failures or skips')
PY
