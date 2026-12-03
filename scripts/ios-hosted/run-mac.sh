#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]] || { echo 'Requires Apple Silicon macOS'; exit 1; }
[[ "${GITHUB_REPOSITORY:-}" == hype-armor/chat && "${GITHUB_REF:-}" == refs/heads/work/ios-build-preflight && "${GITHUB_RUN_ATTEMPT:-}" == 1 ]]
repo=$(cd "$(dirname "$0")/../.." && pwd)
src="$repo/scripts/ios-hosted"
assets="$repo/web/dist"
[[ -s "$assets/index.html" ]]
find "$assets" -type f -name '*.wasm' -size +0c -print | grep '\.wasm$' >/dev/null
relay_bin="$repo/target/debug/chat-server"
[[ -x "$relay_bin" && "$(lipo -archs "$relay_bin")" == arm64 ]]
openssl_prefix=$(brew --prefix openssl@3)
postgres_prefix=$(brew --prefix postgresql@18)
export PATH="$openssl_prefix/bin:$postgres_prefix/bin:$PATH"
# Keep the Unix socket path short on Darwin. This directory is unique and mode 0700.
scratch=$(mktemp -d /tmp/chat-ios.XXXXXXXX)
udid='' proxy='' probe='' relay=''
cleanup() {
  local outcome=$? cleanup_status=0 pid
  trap - EXIT
  for pid in "$proxy" "$probe" "$relay"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  if [[ -f "$scratch/db/postmaster.pid" ]]; then
    pg_ctl -D "$scratch/db" -m fast -t 10 -w stop > "$scratch/pg-stop.log" 2>&1 || cleanup_status=1
  fi
  if [[ -n "$udid" ]]; then
    xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true
    xcrun simctl delete "$udid" >/dev/null 2>&1 || cleanup_status=1
  fi
  rm -rf -- "$scratch" || cleanup_status=1
  if (( cleanup_status != 0 )); then echo 'Disposable-resource cleanup failed' >&2; exit 1; fi
  exit "$outcome"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Ports are reserved for this fresh runner only. A collision fails closed.
origin=https://localhost:9443
db_port=15437
relay_port=18073
runner_nonce=$(openssl rand -hex 16)
app_nonces=()
for _ in {1..4}; do app_nonces+=("$(openssl rand -hex 16)"); done
mkdir "$scratch/proof" "$scratch/dbsocket" "$scratch/home"
for nonce in "$runner_nonce" "${app_nonces[@]}"; do mkdir "$scratch/proof/$nonce"; done
evidence="${RUNNER_TEMP:?}/chat-ios-hosted-evidence"
mkdir -m 700 "$evidence"
printf 'commit=%s\n' "$(git -C "$repo" rev-parse HEAD)" > "$evidence/stages.txt"
xcodebuild -version >> "$evidence/stages.txt"

openssl rand -hex 24 > "$scratch/db.pass"
initdb -D "$scratch/db" -U chat_ci -A scram-sha-256 --pwfile="$scratch/db.pass" --no-locale > "$scratch/pg-init.log" 2>&1
pg_ctl -D "$scratch/db" -l "$scratch/pg.log" -o "-h 127.0.0.1 -p $db_port -k $scratch/dbsocket" -t 20 -w start >/dev/null
password=$(<"$scratch/db.pass")
env -i PATH="$PATH" HOME="$scratch/home" CHAT_BIND="127.0.0.1:$relay_port" \
  CHAT_METRICS_BIND= CHAT_REGISTRATION=open \
  DATABASE_URL="postgresql://chat_ci:$password@127.0.0.1:$db_port/postgres" \
  "$relay_bin" > "$scratch/relay.log" 2>&1 &
relay=$!
unset password

openssl req -quiet -new -newkey rsa:2048 -noenc -x509 -sha256 -days 1 -subj '/CN=Disposable chat iOS CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$scratch/ca.key" -out "$scratch/ca.pem"
openssl req -quiet -new -newkey rsa:2048 -noenc -subj '/CN=localhost' -keyout "$scratch/leaf.key" -out "$scratch/leaf.csr"
printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'subjectAltName=DNS:localhost' \
  'keyUsage=critical,digitalSignature,keyEncipherment' 'extendedKeyUsage=serverAuth' > "$scratch/leaf.ext"
openssl x509 -req -in "$scratch/leaf.csr" -CA "$scratch/ca.pem" -CAkey "$scratch/ca.key" -CAcreateserial \
  -days 1 -sha256 -extfile "$scratch/leaf.ext" -out "$scratch/leaf.pem" > "$scratch/leaf.log" 2>&1

python3 "$src/preflight.py" "$scratch/probe.sock" "$origin" "$scratch/proof" "$runner_nonce" "${app_nonces[@]}" > "$scratch/probe.log" 2>&1 &
probe=$!
python3 - "$repo/deploy/docker/security-headers.inc.template" "$assets" "$scratch" "$relay_port" "$runner_nonce" "${app_nonces[@]}" <<'PY'
from pathlib import Path
import re, sys
headers, assets, scratch, relay, *nonces = sys.argv[1:]
probes = ' '.join(f'/__hosted_preflight/{nonce}/*' for nonce in nonces)
lines = ['{', '  admin off', '  auto_https disable_redirects', '  servers {', '    protocols h1 h2', '  }', '}',
         'https://localhost:9443 {', '  bind 127.0.0.1', f'  tls "{scratch}/leaf.pem" "{scratch}/leaf.key"']
for name, value in re.findall(r'^add_header (\S+) "(.*)" always;$', Path(headers).read_text(), flags=re.M):
    # Some WebKit versions do not match WSS against 'self'. Allow only this exact port.
    value = value.replace('${CSP_CONNECT_EXTRA}', 'wss://localhost:9443')
    lines.append(f'  header {name} "{value}"')
lines.extend([f'  @probe path {probes}', '  handle @probe {', f'    reverse_proxy unix/{scratch}/probe.sock', '  }',
              '  @api path /v1/* /readyz', '  handle @api {', f'    reverse_proxy 127.0.0.1:{relay}', '  }',
              '  handle {', f'    root * "{assets}"', '    file_server', '  }', '}'])
assert any('Content-Security-Policy' in line for line in lines)
Path(scratch, 'Caddyfile').write_text('\n'.join(lines) + '\n')
PY
env -i PATH="$PATH" HOME="$scratch/home" caddy run --adapter caddyfile --config "$scratch/Caddyfile" > "$scratch/proxy.log" 2>&1 &
proxy=$!
for _ in {1..30}; do
  if [[ -f "$scratch/proof/ready" ]] && curl --noproxy '*' --ipv4 --cacert "$scratch/ca.pem" \
      -fsS "$origin/readyz" > "$scratch/ready" 2>/dev/null && [[ "$(<"$scratch/ready")" == ready ]]; then break; fi
  kill -0 "$relay" "$proxy" "$probe"
  sleep 1
done
[[ -f "$scratch/proof/ready" && -f "$scratch/ready" && "$(<"$scratch/ready")" == ready ]]
pg_pid=$(head -1 "$scratch/db/postmaster.pid")
for owned in "$proxy:9443" "$relay:$relay_port" "$pg_pid:$db_port"; do
  pid=${owned%%:*}
  port=${owned##*:}
  address=$(lsof -nP -a -p "$pid" -iTCP -sTCP:LISTEN -Fn | awk '/^n/ {print substr($0,2)}')
  [[ "$address" == "127.0.0.1:$port" ]]
done
# lsof returns 1 if it finds no sockets that match. Confirm all processes are live separately.
kill -0 "$proxy" "$relay" "$pg_pid" "$probe"
if lsof -nP -a -p "$proxy,$relay,$pg_pid,$probe" -iUDP -Fn > "$scratch/udp.log"; then
  echo 'Unexpected test-process UDP listener' >&2; exit 1
fi
if lsof -nP -a -p "$probe" -iTCP -sTCP:LISTEN -Fn > "$scratch/probe-tcp.log"; then
  echo 'Transport probe must use its private Unix socket' >&2; exit 1
fi
live_fp=$(openssl s_client -connect 127.0.0.1:9443 -servername localhost -CAfile "$scratch/ca.pem" \
  -verify_hostname localhost -verify_return_error </dev/null 2> "$scratch/s-client.log" | openssl x509 -noout -fingerprint -sha256)
[[ "$live_fp" == "$(openssl x509 -in "$scratch/leaf.pem" -noout -fingerprint -sha256)" ]]
printf '%s\n' 'transport.loopback_only=passed' 'transport.live_certificate=matched' >> "$evidence/stages.txt"
# Verify the actual Caddy/Unix route before creating the Simulator or building the app.
runner_status=0
python3 "$src/runner-probe.py" "$scratch/ca.pem" "$runner_nonce" > "$scratch/runner-proof.txt" 2> "$scratch/runner-probe.log" || runner_status=$?
grep -Ex 'runner\.(document_and_script|https_fetch|wss_echo)=passed' "$scratch/runner-proof.txt" >> "$evidence/stages.txt" || true
if [[ "$runner_status" != 0 || ! -f "$scratch/proof/$runner_nonce/passed" ]]; then
  echo 'Runner HTTPS/WSS route failed; app build not started' >&2
  exit 1
fi

runtime=com.apple.CoreSimulator.SimRuntime.iOS-26-5
xcrun simctl list runtimes -j | python3 -c 'import json,sys; assert any(r["isAvailable"] and r["identifier"] == sys.argv[1] for r in json.load(sys.stdin)["runtimes"])' "$runtime"
udid=$(xcrun simctl create 'Disposable Chat Hosted' com.apple.CoreSimulator.SimDeviceType.iPhone-17 "$runtime")
[[ "$udid" =~ ^[A-Fa-f0-9-]{36}$ ]]
xcrun simctl boot "$udid"
xcrun simctl bootstatus "$udid" -b
printf 'simulator.runtime=%s\n' "$runtime" >> "$evidence/stages.txt"
openssl x509 -in "$scratch/ca.pem" -outform DER -out "$scratch/root.cer"
if ! xcrun simctl keychain "$udid" add-root-cert "$scratch/root.cer" > "$scratch/simulator-import.log" 2>&1; then
  printf '%s\n' 'simulator.error=ca-import' >> "$evidence/stages.txt"
  exit 1
fi
xcrun simctl shutdown "$udid"
xcrun simctl boot "$udid"
xcrun simctl bootstatus "$udid" -b
printf '%s\n' 'simulator.ca_import=passed' >> "$evidence/stages.txt"

cp "$src"/{HostedApp.swift,HostedViewController.swift,HostedTests.swift,ChatProbe.js,capacitor.config.json,project.yml} "$scratch/"
# Capacitor requires the startup resource to exist in the bundle, even for a
# hosted server URL. The local placeholders serve no app or fixture content.
python3 - "$scratch" "${app_nonces[@]}" <<'PY'
from pathlib import Path
import json, sys
scratch = Path(sys.argv[1])
paths = [f'/__hosted_preflight/{nonce}/index.html' for nonce in sys.argv[2:]]
for path in paths:
    placeholder = scratch / 'public' / path[1:]
    placeholder.parent.mkdir(parents=True, exist_ok=True)
    placeholder.write_text('<!doctype html><title>No bundled app</title>\n')
(scratch / 'ProbeRoutes.json').write_text(json.dumps(paths))
PY
(cd "$scratch" && xcodegen generate > "$scratch/xcodegen.log" 2>&1)
destination="platform=iOS Simulator,id=$udid"
if ! xcodebuild -project "$scratch/ChatIOSHosted.xcodeproj" -scheme ChatIOSHosted -configuration Debug \
    -sdk iphonesimulator -destination "$destination" -derivedDataPath "$scratch/build" \
    -jobs "$(sysctl -n hw.logicalcpu)" ARCHS=arm64 DEVELOPMENT_TEAM= PROVISIONING_PROFILE= \
    PROVISIONING_PROFILE_SPECIFIER= CODE_SIGN_ENTITLEMENTS= CODE_SIGNING_ALLOWED=YES \
    build-for-testing > "$scratch/xcode-build.log" 2>&1; then
  # Publish only source locations, never compiler messages or absolute paths.
  grep -oE '(HostedApp|HostedTests|HostedViewController)\.swift:[0-9]+:[0-9]+: error:' "$scratch/xcode-build.log" \
    | sort -u >> "$evidence/stages.txt" || true
  echo 'Xcode simulator build-for-testing failed' >&2
  exit 1
fi
product="$scratch/build/Build/Products/Debug-iphonesimulator/ChatIOSHosted.app"
[[ "$(lipo -archs "$product/ChatIOSHosted")" == arm64 ]]
[[ ! -e "$product/embedded.mobileprovision" && ! -e "$product/embedded.provisionprofile" ]]
xcrun vtool -arch arm64 -show-build "$product/ChatIOSHosted" | grep -E 'platform[[:space:]]+IOSSIMULATOR' >/dev/null
codesign --verify --strict --deep "$product"
codesign -dvv "$product" > "$scratch/codesign.log" 2>&1
grep -Fx 'Signature=adhoc' "$scratch/codesign.log" >/dev/null
grep -Fx 'TeamIdentifier=not set' "$scratch/codesign.log" >/dev/null
testplans=("$scratch"/build/Build/Products/*.xctestrun)
[[ ${#testplans[@]} == 1 && -f "${testplans[0]}" ]]
python3 - "$product" "${testplans[0]}" <<'PY'
import pathlib, plistlib, sys
app, plan = map(pathlib.Path, sys.argv[1:])
info = plistlib.loads((app / 'Info.plist').read_bytes())
assert info['DTPlatformName'] == 'iphonesimulator' and info['CFBundleIdentifier'] == 'org.hypearmor.chat.ioshosted'
assert 'NSAppTransportSecurity' not in info

def app_paths(node):
    if isinstance(node, dict):
        if 'UITargetAppPath' in node:
            yield node['UITargetAppPath']
        for value in node.values():
            yield from app_paths(value)
    elif isinstance(node, list):
        for value in node:
            yield from app_paths(value)

paths = {pathlib.Path(p.replace('__TESTROOT__', str(plan.parent))).resolve()
         for p in app_paths(plistlib.loads(plan.read_bytes()))}
assert paths == {app.resolve()}
PY
printf '%s\n' 'app.signed_arm64_simulator_build=passed' >> "$evidence/stages.txt"
test_status=0
xcodebuild test-without-building -xctestrun "${testplans[0]}" -destination "$destination" \
    -parallel-testing-enabled NO -only-testing:ChatIOSHostedTests/HostedTests/testDisposableChat \
    -resultBundlePath "$scratch/hosted.xcresult" > "$scratch/xcode-test.log" 2>&1 || test_status=$?
container=$(xcrun simctl get_app_container "$udid" org.hypearmor.chat.ioshosted data 2> "$scratch/container.log") || container=''
proof_status=0
python3 "$src/collect-evidence.py" "$container" "$scratch/proof" "$evidence" "${app_nonces[@]}" \
  > "$scratch/collect.log" 2>&1 || proof_status=$?
if [[ "$test_status" != 0 || "$proof_status" != 0 ]]; then
  grep -oE '(Running|Failed): (Capacitor transport peer [12]|signup-a|signup-b|send-first|reply|verify-reply|restored-a|restored-b|verify-relaunch|trusted page not ready|test resource)' \
    "$scratch/xcode-test.log" | sort -u >> "$evidence/stages.txt" || true
  echo 'Signed Capacitor interoperability or its transport proof failed; no retry' >&2
  exit 1
fi
printf '%s\n' 'app.capacitor_transport_both_peers_and_launches=passed' >> "$evidence/stages.txt"
xcrun xcresulttool get test-results summary --path "$scratch/hosted.xcresult" | python3 -c '
import json, sys
r = json.load(sys.stdin)
keys = ["totalTestCount", "passedTests", "failedTests", "skippedTests"]
assert [r[k] for k in keys] == [1, 1, 0, 0]
print(json.dumps({k: r[k] for k in keys}))' > "$evidence/test-counts.json"
printf '%s\n' 'app.signup_and_two_way_delivery=passed' 'app.relaunch_history_and_confirmed_delivery=passed' >> "$evidence/stages.txt"
