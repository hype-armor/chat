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
  case "$2" in
    keychain) [[ "$scenario" != trust-command-fails ]] ;;
    launch)
      if [[ "$scenario" == launch-fails ]]; then
        printf '%s\n' 'An error was encountered processing the command (domain=FBSOpenApplicationServiceErrorDomain, code=1):' \
          "Private detail $route" >&2
        return 1
      fi
      ;;
    openurl)
      case "$scenario" in
        open-fails)
          printf '%s\n' 'An error was encountered processing the command (domain=NSOSStatusErrorDomain, code=-10814):' \
            "Cannot open $4" >&2
          return 1
          ;;
        unknown-failure)
          printf '%s\n' "Custom failure $4" >&2
          return 1
          ;;
        incomplete-probe)
          touch "$dir/document" "$dir/http" "$dir/wss"
          return 0
          ;;
      esac
      touch "$dir/document" "$dir/http" "$dir/wss" "$dir/passed"
      ;;
  esac
}
openssl() {
  case "$1" in
    verify) [[ "$scenario" != failed-chain ]] ;;
    x509) if [[ "$*" != *'-outform DER'* ]]; then echo 'sha256 Fingerprint=MOCK'; fi ;;
    *) return 1 ;;
  esac
}
# Fast-forward the polling deadline in the incomplete-probe test.
sleep() { SECONDS=$((SECONDS + 46)); }
for scenario in success failed-chain trust-command-fails stale-markers launch-fails open-fails unknown-failure incomplete-probe; do
  rm -f -- "$dir/document" "$dir/http" "$dir/wss" "$dir/passed" "$dir/evidence" "$dir/simctl-error.txt"
  touch "$dir/ready"
  : > "$dir/commands"
  if [[ "$scenario" == stale-markers ]]; then touch "$dir/wss"; fi
  outcome=0
  safari_gate "$udid" 'https://localhost:9443' "$route" "$dir" \
    "$dir/ca.pem" "$dir/leaf.pem" "$dir/evidence" > "$dir/gate.log" 2>&1 || outcome=$?
  if grep -Fq -- "$route" "$dir/gate.log"; then exit 1; fi
  case "$scenario" in
    success)
      [[ "$outcome" == 0 && ! -e "$dir/simctl-error.txt" ]]
      grep -Fxq 'safari.wss.echo=passed' "$dir/evidence"
      grep -Fxq "simctl keychain $udid add-root-cert $dir/root.cer" "$dir/commands"
      awk -v udid="$udid" '$0=="simctl bootstatus " udid " -b" {boot=NR}
        $0=="simctl launch " udid " com.apple.mobilesafari" {launch=NR}
        $0 ~ /^simctl openurl / {open=NR}
        END {exit !(boot && boot<launch && launch<open)}' "$dir/commands"
      ;;
    failed-chain|stale-markers)
      [[ "$outcome" != 0 && ! -s "$dir/commands" && ! -e "$dir/evidence" ]]
      ;;
    trust-command-fails)
      [[ "$outcome" != 0 && ! -e "$dir/evidence" ]]
      if grep -Eq 'shutdown|launch|openurl' "$dir/commands"; then exit 1; fi
      ;;
    launch-fails)
      [[ "$outcome" != 0 && ! -e "$dir/evidence" ]]
      grep -Fxq 'safari.error=launch' "$dir/gate.log"
      [[ "$(<"$dir/simctl-error.txt")" == 'safari.simctl.error=FBSOpenApplicationServiceErrorDomain,1' ]]
      if grep -Fq 'simctl openurl' "$dir/commands"; then exit 1; fi
      ;;
    open-fails|unknown-failure)
      [[ "$outcome" != 0 && ! -e "$dir/evidence" ]]
      grep -Fxq 'safari.error=openurl' "$dir/gate.log"
      if [[ "$scenario" == open-fails ]]; then
        [[ "$(<"$dir/simctl-error.txt")" == 'safari.simctl.error=NSOSStatusErrorDomain,-10814' ]]
      else
        [[ "$(<"$dir/simctl-error.txt")" == 'safari.simctl.error=unknown' ]]
      fi
      ;;
    incomplete-probe)
      [[ "$outcome" != 0 && ! -e "$dir/evidence" && ! -e "$dir/simctl-error.txt" ]]
      grep -Fxq 'safari.error=trusted-probe-timeout' "$dir/gate.log"
      ;;
  esac
done
printf '%s\n' '8 mocked Safari gate cases passed'
