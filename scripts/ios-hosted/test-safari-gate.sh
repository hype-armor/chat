#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=scripts/ios-hosted/safari-gate.sh
source "$(dirname "$0")/safari-gate.sh"
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
udid=12345678-1234-1234-1234-123456789abc
route=/__safari_preflight/0123456789abcdef0123456789abcdef
xcrun() {
  printf '%s\n' "$*" >> "$dir/commands"
  case "$*" in
    *'add-root-cert'*) [[ "$scenario" != trust-command-fails ]] ;;
    *'phase=trusted') touch "$dir/document" "$dir/http" "$dir/wss" "$dir/passed" ;;
  esac
}
openssl() {
  case "$1" in
    verify) [[ "$scenario" != failed-chain ]] ;;
    x509) if [[ "$*" != *'-outform DER'* ]]; then echo 'sha256 Fingerprint=MOCK'; fi ;;
    *) return 1 ;;
  esac
}
for scenario in success failed-chain trust-command-fails stale-markers; do
  rm -f -- "$dir/document" "$dir/http" "$dir/wss" "$dir/passed" "$dir/evidence"
  touch "$dir/ready"
  : > "$dir/commands"
  if [[ "$scenario" == stale-markers ]]; then touch "$dir/wss"; fi
  outcome=0
  safari_gate "$udid" 'https://localhost:9443' "$route" "$dir" \
    "$dir/ca.pem" "$dir/leaf.pem" "$dir/evidence" || outcome=$?
  case "$scenario" in
    success)
      [[ "$outcome" == 0 ]]
      grep -Fxq 'safari.wss.echo=passed' "$dir/evidence"
      grep -Fxq "simctl keychain $udid add-root-cert $dir/root.cer" "$dir/commands"
      ;;
    failed-chain|stale-markers)
      [[ "$outcome" != 0 && ! -s "$dir/commands" && ! -e "$dir/evidence" ]]
      ;;
    trust-command-fails)
      [[ "$outcome" != 0 && ! -e "$dir/evidence" ]]
      ! grep -q 'shutdown\|phase=trusted' "$dir/commands"
      ;;
  esac
done
printf '%s\n' '4 mocked Safari gate cases passed'
