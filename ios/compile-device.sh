#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]] || { echo 'Requires Apple Silicon macOS'; exit 1; }
[[ "${GITHUB_REPOSITORY:-}" == hype-armor/chat && "${GITHUB_REF:-}" == refs/heads/work/ios-build-preflight && "${GITHUB_RUN_ATTEMPT:-}" == 1 ]]
[[ $# == 1 && "$1" == https://chat.invalid ]]
[[ "${GITHUB_EVENT_NAME:-}" == push ]]
python3 - "$GITHUB_EVENT_PATH" <<'PY'
import json, sys
with open(sys.argv[1]) as file:
    event = json.load(file)
assert event['before'] == '5101ec0d2d96fdd8d7d93c42a9fc2ce52162d12a'
assert event['forced'] is False and event['deleted'] is False
PY
src=$(cd "$(dirname "$0")" && pwd)
scratch=$(mktemp -d "${RUNNER_TEMP:?}/chat-iphone-build.XXXXXXXX")
cleanup() { rm -rf -- "$scratch"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
evidence="$RUNNER_TEMP/chat-iphone-compile-evidence"
mkdir -m 700 "$evidence"
{
  printf 'commit=%s\n' "$(git -C "$src" rev-parse HEAD)"
  xcodebuild -version
  printf 'iphoneos.sdk=%s\n' "$(xcrun --sdk iphoneos --show-sdk-version)"
} > "$evidence/compile.txt"
cp "$src"/{AppDelegate.swift,HostedOrigin.swift,capacitor.config.json,project.yml} "$scratch/"
cp -R "$src/public" "$scratch/public"
cp "$src/../LICENSE" "$scratch/LICENSE"
cp -R "$src/ThirdPartyNotices" "$scratch/ThirdPartyNotices"
python3 "$src/origin.py" "$1" "$scratch/ChatOrigin.plist"
(cd "$scratch" && xcodegen generate)

# Exactly one build: no Simulator, device install, archive, or export.
xcodebuild -project "$scratch/ChatIOSDevice.xcodeproj" -scheme ChatIOSDevice -configuration Debug \
  -sdk iphoneos -destination 'generic/platform=iOS' -derivedDataPath "$scratch/build" \
  -jobs "$(sysctl -n hw.logicalcpu)" ARCHS=arm64 ONLY_ACTIVE_ARCH=NO \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY= CODE_SIGN_ENTITLEMENTS= \
  DEVELOPMENT_TEAM= PROVISIONING_PROFILE= PROVISIONING_PROFILE_SPECIFIER= build
app="$scratch/build/Build/Products/Debug-iphoneos/ChatIOSDevice.app"
[[ "$(lipo -archs "$app/ChatIOSDevice")" == arm64 ]]
xcrun vtool -arch arm64 -show-build "$app/ChatIOSDevice" | grep -E 'platform[[:space:]]+IOS[[:space:]]*$' >/dev/null
[[ ! -e "$app/_CodeSignature" && ! -e "$app/embedded.mobileprovision" && ! -e "$app/embedded.provisionprofile" ]]
cmp "$src/public/index.html" "$app/public/index.html"
cmp "$src/../LICENSE" "$app/LICENSE"
diff -r "$src/ThirdPartyNotices" "$app/ThirdPartyNotices"
cmp "$src/capacitor.config.json" "$app/capacitor.config.json"
python3 - "$app/Info.plist" "$scratch/ChatOrigin.plist" "$app/ChatOrigin.plist" <<'PY'
from pathlib import Path
import plistlib, sys
info, expected_origin, built_origin = [plistlib.loads(Path(path).read_bytes()) for path in sys.argv[1:]]
assert built_origin == expected_origin
assert info['DTPlatformName'] == 'iphoneos'
assert info['CFBundleIdentifier'] == 'org.hypearmor.chat.iosdevice'
assert 'NSAppTransportSecurity' not in info
PY
manifests=$(find "$app" -name PrivacyInfo.xcprivacy -type f | wc -l | tr -d ' ')
printf '%s\n' 'app.unsigned_arm64_iphoneos_compile=passed' 'app.root_embedded_provisioning=absent' \
  "app.privacy_manifest_files=$manifests" 'app.distribution_sdk_signatures=not-checked' >> "$evidence/compile.txt"
