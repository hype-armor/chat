#!/usr/bin/env python3
"""Select the strict audit policy or the temporary, exact-version PR policy."""

from datetime import date, datetime, timezone
import os
from pathlib import Path
import tomllib


ADVISORY = "RUSTSEC-2026-0620"
EXPIRY = date(2027, 1, 1)
DALEK_4_1_3 = (
    "4.1.3",
    "registry+https://github.com/rust-lang/crates.io-index",
    "97fb8b7c4503de7d6ae7b42ab72a5a59857b4c937ec27a3d4539dba95b5ab2be",
)
REASON = "Development PR only: crates.io curve25519-dalek 4.1.3 on stable Rust; remove in #295"
BASELINE_CARGO_CONFIG = {
    "target": {"wasm32-unknown-unknown": {"rustflags": ["--cfg", 'getrandom_backend="wasm_js"']}},
}


def uses_baseline_toolchain(workspace):
    # Rustup and Cargo prefer their legacy, extensionless files when both
    # forms exist. A replacement source can keep the crates.io lock source ID.
    for name in ("rust-toolchain", ".cargo/config"):
        override = workspace / name
        if override.exists() or override.is_symlink():
            return False
    toolchain_file = workspace / "rust-toolchain.toml"
    cargo_file = workspace / ".cargo/config.toml"
    if any(not path.is_file() or path.is_symlink() for path in (toolchain_file, cargo_file)):
        return False
    toolchain = tomllib.loads(toolchain_file.read_text(encoding="utf-8"))["toolchain"]
    return (
        toolchain.get("channel") == "stable" and "path" not in toolchain
        and tomllib.loads(cargo_file.read_text(encoding="utf-8")) == BASELINE_CARGO_CONFIG
    )


def select_policy(workspace, pr_validation, today):
    strict = workspace / "deny.toml"
    text = strict.read_text(encoding="utf-8")
    policy = tomllib.loads(text)
    ignores = policy["advisories"]["ignore"]
    if any((item if isinstance(item, str) else item.get("id")) == ADVISORY for item in ignores):
        raise SystemExit(f"{ADVISORY} must not be ignored by the strict audit policy")
    if not pr_validation or today >= EXPIRY or not uses_baseline_toolchain(workspace):
        return strict

    with (workspace / "Cargo.lock").open("rb") as lock:
        packages = tomllib.load(lock)["package"]
    dalek = [(pkg.get("version"), pkg.get("source"), pkg.get("checksum")) for pkg in packages
             if pkg["name"] == "curve25519-dalek"]
    if dalek != [DALEK_4_1_3]:
        return strict

    # Keep one source of truth for the policy. Check that this edit changes only
    # the approved ignore, even if the format of deny.toml changes later.
    marker = "\nignore = [\n"
    if text.count(marker) != 1:
        raise SystemExit("Cannot locate the advisory ignore list in deny.toml")
    exception = f'    {{ id = "{ADVISORY}", reason = "{REASON}" }},\n'
    pr_text = text.replace(marker, marker + exception, 1)
    ignores.insert(0, {"id": ADVISORY, "reason": REASON})
    if tomllib.loads(pr_text) != policy:
        raise SystemExit("PR audit policy changes more than the approved advisory exception")

    selected = workspace / ".deny-pr-audit.toml"
    with selected.open("x", encoding="utf-8") as output:
        output.write(pr_text)
    print(f"::warning title=Temporary PR dependency audit exception::{ADVISORY} for crates.io "
          f"curve25519-dalek 4.1.3 only. Not release clearance. Expires {EXPIRY} UTC. Remove in #295.")
    return selected


if __name__ == "__main__":
    selected = select_policy(Path.cwd(), os.environ.get("CHAT_PR_AUDIT_EXCEPTION") == "true",
                             datetime.now(timezone.utc).date())
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print(f"config={selected.name}", file=output)
