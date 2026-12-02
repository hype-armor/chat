#!/usr/bin/env bash
# Verify the RustSec workaround in the environment that builds the artifact.
set -euo pipefail

for override in RUSTC_BOOTSTRAP RUSTC RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER \
  CARGO_BUILD_RUSTC CARGO_BUILD_RUSTC_WRAPPER CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER; do
  if [[ -v $override ]]; then
    printf 'Release Rust compiler override is not allowed: %s\n' "$override" >&2
    exit 1
  fi
done

rust_version=$(rustc --version)
cargo_version=$(cargo --version)
stable='[0-9]+\.[0-9]+\.[0-9]+([[:space:]]|$)'
if [[ ! $rust_version =~ ^rustc[[:space:]]$stable || ! $cargo_version =~ ^cargo[[:space:]]$stable ]]; then
  printf 'Release builds require stable Rust and Cargo.\n' >&2
  exit 1
fi
printf 'Release toolchain: %s; %s\n' "$rust_version" "$cargo_version"
