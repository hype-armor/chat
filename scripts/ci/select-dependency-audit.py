#!/usr/bin/env python3
"""Select the strict audit policy or the temporary, exact-version policy."""

from datetime import date, datetime, timezone
from hashlib import sha256
import json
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
EXCEPTION_SCOPES = {"pr-validation", "main-images", "main-prerelease"}
# A publication recipe change needs a new review of the stable-Rust workaround.
# Fall back to strict policy rather than assuming the new recipe still uses it.
CARGO_BUILD_FILES = {
    "Cargo.toml": "11a66fbe5ea92e9ed75023af47d60c12a580b4b5f944f78616f3a5521a7f7036",
    "crates/chat-bot/Cargo.toml": "770550f6f120cbd771f977999930eb1e97df6326776b37d2cc0228fc587b021f",
    "crates/chat-core/Cargo.toml": "c3743bd357407dba31ab3d0ca117937f42b18dc1de4e33a588c1ab2510ee9055",
    "crates/chat-echo/Cargo.toml": "572c425b682de648b41302cb35cb4190f2f683084b7b19de8f9610ebd19a5637",
    "crates/chat-proto/Cargo.toml": "d81c270c0eb12f97f325e48f3fae0e566bea643d0d2dd798b7e3bdddb7540859",
    "crates/chat-proto/build.rs": "bd1a60120e2a7199871f836d33be631dd5c8a2f43582cf49cd1560b6863a81c5",
    "crates/chat-server/Cargo.toml": "d6bb21332827fa8b8dafa606e0373289a7fc0107ac4777b900e7e0e5b07a9241",
}
SHARED_BUILD_FILES = {
    **CARGO_BUILD_FILES,
    "scripts/build-wasm.sh": "05cdbc9a62d257da6425a00b5ae13490e6c992d1378a7a47f104b03c053ac168",
    "scripts/wasm-bindgen-version.sh": "c8d6955699ac73a31609ce0d03cd4ef32a3ea48b1b7ebc555c9cce2629e073f4",
    "scripts/ci/check-stable-release-rust.sh": "832add34f83c4302aae31197f12d7902d184db28baa49dcda09c5943e2a8a3fe",
}
PUBLICATION_RECIPES = {
    "main-images": {
        **SHARED_BUILD_FILES,
        ".github/workflows/images.yml": "14b294d3cac8e2a1bb7def0de266379b85a6b16629ad8a8283e1281695dbd853",
        ".dockerignore": "f8842d7cb622911e84c820d32479a4ff2df8b83fa5f39b415abed631e23b54ae",
        "deploy/docker/server.Dockerfile": "f96d135fdbc1caab267172882af402aa9b47482a972fb442234402a8a6e6aef8",
        "deploy/docker/web.Dockerfile": "0f397f7a246f7ff698d59aa82b6fb5dfc1ec45e79f58cc0882ef78d632eda4c0",
    },
    "main-prerelease": {
        **SHARED_BUILD_FILES,
        ".github/workflows/release.yml": "32236eb734717c23b8080c353e56a3d41d4db2d4d9d4548746550d5bc8511750",
    },
}
DOCKER_IGNORE_OVERRIDES = (
    "deploy/docker/server.Dockerfile.dockerignore",
    "deploy/docker/web.Dockerfile.dockerignore",
)
BASELINE_CARGO_CONFIG = {
    "target": {"wasm32-unknown-unknown": {"rustflags": ["--cfg", 'getrandom_backend="wasm_js"']}},
}


def audit_scope(event_name, ref, workflow_ref, repository, event):
    if not isinstance(event, dict):
        return "strict"
    prefix = f"{repository}/.github/workflows/"
    if (repository and event_name == "pull_request" and workflow_ref.startswith(prefix + "ci.yml@")
            and event.get("action") in ("opened", "synchronize", "reopened")):
        return "pr-validation"

    main = "refs/heads/main"
    if repository != "hype-armor/chat" or ref != main:
        return "strict"
    if (event_name == "push" and workflow_ref == prefix + f"images.yml@{main}"
            and event.get("ref") == main and event.get("deleted") is False):
        return "main-images"
    if (event_name == "pull_request" and workflow_ref == prefix + f"release.yml@{main}"
            and event.get("action") == "closed"):
        pull = event.get("pull_request")
        if isinstance(pull, dict) and pull.get("merged") is True:
            base = pull.get("base")
            if isinstance(base, dict) and base.get("ref") == "main":
                return "main-prerelease"
    return "strict"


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


def uses_reviewed_recipe(workspace, scope):
    if scope in PUBLICATION_RECIPES:
        # A new default Cargo build script also changes the reviewed recipe.
        build_files = {path.relative_to(workspace).as_posix()
                       for pattern in ("crates/*/Cargo.toml", "crates/*/build.rs")
                       for path in workspace.glob(pattern)}
        if build_files != CARGO_BUILD_FILES.keys() - {"Cargo.toml"}:
            return False
    if scope == "main-images":
        for name in DOCKER_IGNORE_OVERRIDES:
            override = workspace / name
            if override.exists() or override.is_symlink():
                return False
    for name, digest in PUBLICATION_RECIPES.get(scope, {}).items():
        path = workspace / name
        if not path.is_file() or path.is_symlink() or sha256(path.read_bytes()).hexdigest() != digest:
            return False
    return True


def select_policy(workspace, scope, today):
    strict = workspace / "deny.toml"
    text = strict.read_text(encoding="utf-8")
    policy = tomllib.loads(text)
    ignores = policy["advisories"]["ignore"]
    if any((item if isinstance(item, str) else item.get("id")) == ADVISORY for item in ignores):
        raise SystemExit(f"{ADVISORY} must not be ignored by the strict audit policy")
    if scope not in EXCEPTION_SCOPES or today >= EXPIRY or not uses_baseline_toolchain(workspace):
        return strict
    if not uses_reviewed_recipe(workspace, scope):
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
    reason = f"Temporary {scope}: crates.io curve25519-dalek 4.1.3 on stable Rust; remove in #295"
    exception = f'    {{ id = "{ADVISORY}", reason = "{reason}" }},\n'
    temporary_text = text.replace(marker, marker + exception, 1)
    ignores.insert(0, {"id": ADVISORY, "reason": reason})
    if tomllib.loads(temporary_text) != policy:
        raise SystemExit("Temporary audit policy changes more than the approved advisory exception")

    selected = workspace / ".deny-temporary-audit.toml"
    with selected.open("x", encoding="utf-8") as output:
        output.write(temporary_text)
    print(f"::warning title=Temporary dependency audit exception::{scope}: {ADVISORY} for crates.io "
          f"curve25519-dalek 4.1.3 on stable Rust only. Expires {EXPIRY} UTC. Remove in #295.")
    return selected


if __name__ == "__main__":
    payload = os.environ.get("GITHUB_EVENT_PATH")
    event = json.loads(Path(payload).read_text(encoding="utf-8")) if payload else {}
    scope = audit_scope(*(os.environ.get(key, "") for key in (
        "GITHUB_EVENT_NAME", "GITHUB_REF", "GITHUB_WORKFLOW_REF", "GITHUB_REPOSITORY",
    )), event)
    selected = select_policy(Path.cwd(), scope, datetime.now(timezone.utc).date())
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print(f"config={selected.name}", file=output)
