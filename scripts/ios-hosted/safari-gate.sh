#!/usr/bin/env bash
# Source from the owning job script. The owner must create and delete its simulator,
# bind the HTTPS listener to loopback, and keep the run's probe URL private.
# This gate proves only positive HTTPS/WSS behavior. Negative TLS tests run on Linux.
safari_gate() {
  local udid=$1 origin=$2 route=$3 proof=$4 ca=$5 leaf=$6 public_evidence=$7
  local cutoff rc fingerprint
  [[ "$udid" =~ ^[A-Fa-f0-9]{8}(-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}$ &&
     "$origin" == https://localhost:9443 && "$route" =~ ^/__safari_preflight/[a-f0-9]{32}$ ]] || { safari_error invalid-input; return 1; }
  # The marker directory must belong to this run and have no client evidence yet.
  [[ -f "$proof/ready" && ! -e "$proof/document" && ! -e "$proof/http" && ! -e "$proof/root.cer" &&
     ! -e "$proof/wss" && ! -e "$proof/passed" && ! -e "$public_evidence" ]] || { safari_error stale-proof; return 1; }
  openssl verify -CAfile "$ca" -purpose sslserver -verify_hostname localhost "$leaf" >/dev/null || { safari_error leaf-verification; return 1; }

  # Only the disposable simulator trust store is modified.
  openssl x509 -in "$ca" -outform DER -out "$proof/root.cer" || { safari_error root-conversion; return 1; }
  xcrun simctl keychain "$udid" add-root-cert "$proof/root.cer" || { safari_error simulator-import; return 1; }
  xcrun simctl shutdown "$udid" || { safari_error shutdown; return 1; }
  xcrun simctl boot "$udid" || { safari_error boot; return 1; }
  xcrun simctl bootstatus "$udid" -b || { safari_error bootstatus; return 1; }
  # Verify that Simulator can launch Safari by its bundle identifier. Only the
  # HTTPS/WSS markers prove that Safari loaded the page and reached the endpoint.
  safari_simctl "$proof" launch "$udid" com.apple.mobilesafari || { safari_error launch; return 1; }
  safari_simctl "$proof" openurl "$udid" "$origin$route/index.html?phase=trusted" || { safari_error openurl; return 1; }
  cutoff=$((SECONDS + 45))
  rc=1
  while (( SECONDS < cutoff )); do
    if [[ -f "$proof/document" && -f "$proof/http" && -f "$proof/wss" && -f "$proof/passed" ]]; then
      rc=0
      break
    fi
    sleep 1
  done
  if (( rc != 0 )); then
    safari_error trusted-probe-timeout
    return 1
  fi
  fingerprint=$(openssl x509 -in "$leaf" -noout -fingerprint -sha256) || { safari_error fingerprint; return 1; }
  printf '%s\n' 'safari.https.trusted=passed' 'safari.wss.echo=passed' "$fingerprint" > "$public_evidence"
}

safari_error() { printf 'safari.error=%s\n' "$1" >&2; }

safari_simctl() {
  local proof=$1 raw
  shift
  if raw=$(xcrun simctl "$@" 2>&1); then return 0; fi
  # The raw message can contain the private URL. Never log it or write it to disk.
  printf '%s' "$raw" | python3 "${BASH_SOURCE[0]%/*}/simctl-error.py" > "$proof/simctl-error.txt" 2>/dev/null ||
    printf '%s\n' 'safari.simctl.error=unknown' > "$proof/simctl-error.txt"
  return 1
}
