#!/usr/bin/env python3
"""Validate fail-fast CI dependencies and retained checks. Requires PyYAML."""

from contextlib import redirect_stdout
from copy import deepcopy
from datetime import date
from io import StringIO
from pathlib import Path
import runpy
from subprocess import run
from tempfile import TemporaryDirectory
import tomllib
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github/workflows"
CHEAP = {"dependency-audit", "build-controls", "helm", "web-checks"}
EXPENSIVE = (
    "cargo clippy", "cargo test", "cargo build", "cargo install",
    "scripts/build-wasm.sh", "pnpm build", "pnpm test",
    "playwright install", "playwright test", "pnpm --filter web e2e",
    "docker run",
)


def dependencies(job):
    value = job.get("needs", [])
    return {value} if isinstance(value, str) else set(value)


def commands(job):
    return "\n".join(step.get("run", "") for step in job.get("steps", []))


def validate_required_execution(workflow, gates=frozenset(), allow_failure_logs=False):
    for name, job in workflow["jobs"].items():
        assert "continue-on-error" not in job, f"Required job can fail softly: {name}"
        if name not in gates:
            assert "if" not in job, f"Required job can skip or bypass validation: {name}"
        for step in job.get("steps", []):
            assert "continue-on-error" not in step, f"Required step can fail softly: {name}"
            run = step.get("run", "")
            failure_log = allow_failure_logs and name == "web-browser" and (
                run == "docker logs livekit > target/livekit.log 2>&1 || true"
                or (step.get("uses", "").startswith("actions/upload-artifact@")
                    and step.get("with", {}).get("name") == "e2e-server-log")
            )
            if failure_log:
                assert step.get("if") == "failure()"
            else:
                assert "if" not in step, f"Required step can skip validation: {name}"
                assert "||" not in run, f"Required command can hide failure: {name}"


def validate(workflow):
    validate_required_execution(workflow, {"rust", "web"}, allow_failure_logs=True)
    jobs = workflow["jobs"]
    assert "workflow_call" in workflow["on"], "CI must support reusable calls"
    assert "pull_request" in workflow["on"], "PRs must run CI"
    assert "push" not in workflow["on"], "Images owns main and tag pushes"
    assert workflow["permissions"] == {"contents": "read"}
    assert CHEAP <= jobs.keys()
    assert jobs["dependency-audit"]["uses"] == "./.github/workflows/security.yml"
    assert jobs["dependency-audit"]["permissions"] == {"contents": "read"}

    def ancestors(name, visiting=frozenset()):
        assert name in jobs, f"Unknown dependency: {name}"
        assert name not in visiting, f"Dependency cycle: {name}"
        direct = dependencies(jobs[name])
        return direct | set().union(*(
            ancestors(dep, visiting | {name}) for dep in direct
        ))

    for name, job in jobs.items():
        before = ancestors(name)
        expensive = bool(job.get("services")) or any(
            marker in commands(job) for marker in EXPENSIVE
        )
        if name in CHEAP:
            assert not expensive, f"Cheap job starts expensive work: {name}"
        if expensive:
            assert CHEAP <= before, f"Static checks do not gate {name}"
            assert "if" not in job, f"Expensive job can bypass failed needs: {name}"
            if name != "rust-checks":
                assert "rust-checks" in before, f"Clippy does not gate {name}"
        if job.get("services") or "playwright" in commands(job):
            assert "web-build" in before, f"Build and full units do not gate {name}"

    required = {
        "build-controls": [
            "cargo fmt --all --check", "python3 scripts/test-ci-graph.py",
            "bash -n scripts/compose-build.sh scripts/test-compose-build.sh",
            "scripts/test-compose-build.sh", "docker buildx build --check",
        ],
        "helm": ["helm lint", "helm template", "shellcheck scripts/*.sh"],
        "web-checks": [
            "test ! -e web/src/core/pkg", "scripts/ci/wasm-types/chat_core.d.ts",
            "pnpm typecheck", "vitest run", "src/core/replies.test.ts",
            "src/core/deletions.test.ts", "src/core/me-deletion-sync.test.ts",
            "src/core/devices.test.ts", "src/core/calls.test.ts", "src/ui/deletion.test.ts",
        ],
        "rust-checks": [
            "cargo clippy --workspace --all-targets -- -D warnings",
            "cargo clippy -p chat-core --target wasm32-unknown-unknown --features wasm -- -D warnings",
            "cargo test -p chat-core -p chat-proto --lib",
        ],
        "web-build": [
            'cargo install wasm-bindgen-cli --locked --version "$(scripts/wasm-bindgen-version.sh)"',
            "scripts/build-wasm.sh",
            "diff -u scripts/ci/wasm-types/chat_core.d.ts web/src/core/pkg/chat_core.d.ts",
            "pnpm typecheck", "pnpm test", "pnpm build",
        ],
        "rust-integration": ["cargo test --workspace"],
        "web-browser": [
            "cargo build -p chat-server -p chat-echo",
            "playwright install --with-deps chromium firefox webkit",
            "playwright test --config playwright.fixtures.config.ts",
            "pnpm --filter web e2e", "postgres:18", "livekit/livekit-server:v1.13",
        ],
    }
    for name, retained in required.items():
        for command in retained:
            assert command in commands(jobs[name]), f"Missing {name} check: {command}"

    assert dependencies(jobs["web-browser"]) == {"web-build", "rust-integration"}, (
        "Browser setup must wait for successful workspace integration tests"
    )
    failure_upload = next(step for step in jobs["web-browser"]["steps"]
                          if step.get("uses", "").startswith("actions/upload-artifact@"))
    assert failure_upload["with"].get("retention-days") == "1", (
        "Test logs and traces must expire after 1 day"
    )

    build = commands(jobs["web-build"])
    assert build.index("scripts/build-wasm.sh") < build.index("diff -u")
    assert build.index("diff -u") < build.index("pnpm typecheck")
    assert build.index("pnpm test") < build.index("pnpm build")
    upload = next(step for step in jobs["web-build"]["steps"]
                  if step.get("uses", "").startswith("actions/upload-artifact@"))
    assert set(upload["with"]["path"].split()) == {"web/dist", "web/src/core/pkg"}
    download = next(step for step in jobs["web-browser"]["steps"]
                    if step.get("uses", "").startswith("actions/download-artifact@"))
    assert download["with"]["name"] == upload["with"]["name"]
    assert download["with"]["path"] == "web", "Restore the common artifact parent"
    browser = commands(jobs["web-browser"])
    assert browser.index("cargo build") < browser.index("playwright install")
    assert browser.index("cargo build") < browser.index("docker run")
    browser_tests = [step for step in jobs["web-browser"]["steps"]
                     if "playwright test" in step.get("run", "")
                     or step.get("run") == "pnpm --filter web e2e"]
    assert len(browser_tests) == 5
    for step in browser_tests:
        assert step["env"]["PW_ALL_BROWSERS"] == "1"
        assert step["env"]["CI"] == "1"
    fixtures, topic_tabs, standard, channels, topics = browser_tests
    assert "playwright.fixtures.config.ts" in fixtures["run"]
    assert "playwright.topic-tabs.config.ts" in topic_tabs["run"]
    assert "DATABASE_URL" not in topic_tabs["env"]
    assert browser.index(topic_tabs["run"]) < browser.index("docker run")
    assert standard["run"] == "pnpm --filter web e2e"
    assert standard["env"]["E2E_SERVER"] == "1"
    assert standard["env"]["E2E_LIVEKIT"] == "ws://127.0.0.1:7880"
    assert "DATABASE_URL" in standard["env"]
    for step in (fixtures, standard):
        assert "VITE_EXPERIMENTAL_RESTRICTED_CHANNELS" not in step["env"]
        assert "E2E_RESTRICTED_CHANNELS" not in step["env"]
    assert "vite build --outDir dist-restricted-channels" in channels["run"]
    assert "playwright test e2e/restricted-channel.spec.ts" in channels["run"]
    assert channels["env"]["VITE_EXPERIMENTAL_RESTRICTED_CHANNELS"] == "true"
    assert channels["env"]["E2E_RESTRICTED_CHANNELS"] == "1"
    assert channels["env"]["E2E_SERVER"] == "1"
    assert channels["env"]["DATABASE_URL"] == standard["env"]["DATABASE_URL"]
    for step in (fixtures, topic_tabs, standard, channels):
        assert "VITE_EXPERIMENTAL_GROUP_TOPICS" not in step["env"]
        assert "E2E_GROUP_TOPICS" not in step["env"]
    assert "vite build --outDir dist-group-topics" in topics["run"]
    assert "playwright test e2e/group-topic-send.spec.ts" in topics["run"]
    assert topics["env"]["VITE_EXPERIMENTAL_GROUP_TOPICS"] == "true"
    assert topics["env"]["E2E_GROUP_TOPICS"] == "1"
    assert topics["env"]["E2E_SERVER"] == "1"
    assert topics["env"]["DATABASE_URL"] == standard["env"]["DATABASE_URL"]
    assert "E2E_RESTRICTED_CHANNELS" not in topics["env"]
    assert "VITE_EXPERIMENTAL_RESTRICTED_CHANNELS" not in topics["env"]

    for gate, tested in (("rust", "rust-integration"), ("web", "web-browser")):
        job = jobs[gate]
        assert job.get("if") == "always()", f"The {gate} gate must run after failure"
        assert dependencies(job) == {tested}
        assert len(job["steps"]) == 1
        assert job["steps"][0]["run"] == 'test "$RESULT" = success'
        assert job["steps"][0]["env"]["RESULT"] == "${{ needs." + tested + ".result }}"


def validate_publication(images, security):
    validate_required_execution(images)
    validate_required_execution(security)
    assert set(images["on"]) == {"push"}, "Images owns main and tag pushes"
    assert images["on"]["push"]["branches"] == ["main"]
    assert images["on"]["push"]["tags"] == ["v*"]
    assert images["permissions"] == {"contents": "read"}
    validation = images["jobs"]["validation"]
    assert validation["uses"] == "./.github/workflows/ci.yml"
    assert validation["permissions"] == {"contents": "read"}
    assert "if" not in validation, "Every publication must run validation"
    build = images["jobs"]["build"]
    assert dependencies(build) == {"validation"}, "Publication must wait for CI"
    assert "if" not in build, "Publication cannot bypass failed validation"
    assert build["permissions"] == {"contents": "read", "packages": "write"}
    for name, job in images["jobs"].items():
        if name != "build":
            assert job.get("permissions", images["permissions"]) == {"contents": "read"}

    assert set(security["on"]) == {"workflow_call", "schedule", "workflow_dispatch"}, (
        "CI calls the audit; standalone PR and push audits would duplicate it"
    )
    assert security["on"]["schedule"] == [{"cron": "23 4 * * *"}]
    assert security["permissions"] == {"contents": "read"}
    for job in security["jobs"].values():
        assert job.get("permissions", security["permissions"]) == {"contents": "read"}
    assert set(security["jobs"]) == {"deny"}
    checkout, policy, deny = security["jobs"]["deny"]["steps"]
    assert checkout["uses"] == "actions/checkout@11d5960a326750d5838078e36cf38b85af677262"
    assert checkout["with"] == {"ref": "${{ github.sha }}"}
    assert policy["id"] == "policy"
    assert policy["run"] == "python3 scripts/ci/select-dependency-audit.py"
    assert "env" not in policy and "env" not in security["jobs"]["deny"] and "env" not in security
    assert security["on"]["workflow_call"] == "", "The caller cannot opt into an exception"
    assert deny["uses"] == "EmbarkStudios/cargo-deny-action@3c6349835b2b7b196a839186cb8b78e02f7b5f25"
    assert deny["with"] == {
        "command": "check",
        "arguments": "--all-features --locked --config ${{ steps.policy.outputs.config }}",
        "log-level": "warn",
    }


def validate_release(release):
    jobs = release["jobs"]
    assert set(jobs) == {"dependency-audit", "release"}
    validate_required_execution(release, set(jobs))
    assert release["on"] == {"pull_request": {"branches": ["main"], "types": ["closed"]}}
    assert release["permissions"] == {"contents": "read"}
    audit = jobs["dependency-audit"]
    publish = jobs["release"]
    merged = "github.event.pull_request.merged == true"
    assert audit == {
        "if": merged,
        "uses": "./.github/workflows/security.yml",
        "permissions": {"contents": "read"},
    }
    assert publish["if"] == merged
    assert dependencies(publish) == {"dependency-audit"}, "Prereleases must wait for audit"
    assert publish["permissions"] == {"contents": "write"}
    checkout = publish["steps"][0]
    assert checkout["uses"].startswith("actions/checkout@")
    assert checkout["with"]["ref"] == "${{ github.sha }}", "Audit and release must use the same SHA"


def validate_activity(workflow):
    assert workflow["on"] == {"push": {"branches": ["feat/issue-2-activity"]}}
    assert workflow["permissions"] == {"contents": "read"}
    validate_required_execution(workflow)
    jobs = workflow["jobs"]
    assert set(jobs) == {"checks", "release-web", "webkit"}
    assert not dependencies(jobs["checks"])
    assert dependencies(jobs["release-web"]) == {"checks"}
    assert dependencies(jobs["webkit"]) == {"release-web"}
    assert not any(marker in commands(jobs["checks"]) for marker in EXPENSIVE)
    for job in jobs.values():
        assert not job.get("services")
        assert job.get("permissions", {"contents": "read"}) == {"contents": "read"}
        assert not any(marker in commands(job) for marker in (
            "docker push", "npm publish", "gh release", "deploy-pages", "update.sh",
        ))
    build = commands(jobs["release-web"])
    assert build.index("scripts/build-wasm.sh") < build.index("diff -u")
    assert build.index("diff -u") < build.index("pnpm typecheck")
    assert build.index("pnpm test") < build.index("pnpm build")
    assert "playwright install --with-deps webkit" in commands(jobs["webkit"])
    assert "activity-fixture.spec.ts" in commands(jobs["webkit"])
    assert "--project=webkit" in commands(jobs["webkit"])


class GraphTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # BaseLoader keeps the YAML key `on` and quoted environment scalars intact.
        cls.workflow, cls.images, cls.security, cls.release = (
            yaml.load((WORKFLOWS / name).read_text(), Loader=yaml.BaseLoader)
            for name in ("ci.yml", "images.yml", "security.yml", "release.yml")
        )

    def test_current_graph(self):
        validate(self.workflow)

    def test_current_publication_and_audit(self):
        validate_publication(self.images, self.security)
        validate_release(self.release)

    def rejected(self, change):
        workflow = deepcopy(self.workflow)
        change(workflow)
        with self.assertRaises(AssertionError):
            validate(workflow)

    def test_missing_cheap_gate(self):
        for omitted in CHEAP:
            with self.subTest(omitted=omitted):
                self.rejected(lambda w: w["jobs"]["rust-checks"].update(
                    needs=sorted(CHEAP - {omitted})))

    def test_early_database(self):
        self.rejected(lambda w: w["jobs"]["web-checks"].update(
            services={"postgres": {"image": "postgres:18"}}))

    def test_early_compilation(self):
        self.rejected(lambda w: w["jobs"]["web-checks"]["steps"].append(
            {"run": "cargo build -p chat-core"}))

    def test_browser_bypasses_units(self):
        self.rejected(lambda w: w["jobs"]["web-browser"].update(needs="rust-checks"))

    def test_browser_bypasses_integration(self):
        self.rejected(lambda w: w["jobs"]["web-browser"].update(needs="web-build"))

    def test_failure_artifacts_expire_after_1_day(self):
        self.rejected(lambda w: next(
            step for step in w["jobs"]["web-browser"]["steps"]
            if step.get("uses", "").startswith("actions/upload-artifact@")
        )["with"].update({"retention-days": "90"}))

    def test_duplicate_ci_push(self):
        self.rejected(lambda w: w["on"].update(push={"branches": ["main"]}))

    def test_gate_cannot_succeed_after_skip(self):
        self.rejected(lambda w: w["jobs"]["web"].pop("if"))
        self.rejected(lambda w: w["jobs"]["rust"]["steps"][0].update(run="true"))

    def test_broken_artifact_parent(self):
        self.rejected(lambda w: w["jobs"]["web-browser"]["steps"][1]["with"].update(path="."))

    def test_full_units_and_drift_check_are_mandatory(self):
        for command in ("pnpm test", "diff -u"):
            with self.subTest(command=command):
                self.rejected(lambda w: w["jobs"]["web-build"].update(steps=[
                    step for step in w["jobs"]["web-build"]["steps"]
                    if command not in step.get("run", "")
                ]))

    def test_focused_deletion_checks_are_mandatory(self):
        for command in ("src/core/deletions.test.ts", "src/core/me-deletion-sync.test.ts",
                        "src/core/devices.test.ts", "src/core/calls.test.ts", "src/ui/deletion.test.ts"):
            with self.subTest(command=command):
                self.rejected(lambda w: w["jobs"]["web-checks"].update(steps=[
                    {**step, "run": step["run"].replace(command, "")} if "run" in step else step
                    for step in w["jobs"]["web-checks"]["steps"]
                ]))

    def test_all_browser_engines_are_mandatory(self):
        self.rejected(lambda w: next(
            step for step in w["jobs"]["web-browser"]["steps"]
            if step.get("run") == "pnpm --filter web e2e"
        )["env"].update(PW_ALL_BROWSERS="0"))

    def test_cycle(self):
        self.rejected(lambda w: w["jobs"]["rust-checks"].update(needs="web-build"))

    def rejected_publication(self, change):
        images, security = deepcopy(self.images), deepcopy(self.security)
        change(images, security)
        with self.assertRaises(AssertionError):
            validate_publication(images, security)

    def test_cheap_validation_cannot_fail_softly(self):
        self.rejected(lambda w: w["jobs"]["web-checks"].update({"continue-on-error": "true"}))
        self.rejected(lambda w: w["jobs"]["build-controls"]["steps"][1].update(
            {"continue-on-error": "true"}))

    def test_required_validation_cannot_be_conditional(self):
        self.rejected(lambda w: w["jobs"]["helm"].update({"if": "false"}))
        self.rejected(lambda w: next(
            step for step in w["jobs"]["web-build"]["steps"]
            if step.get("run") == "pnpm test"
        ).update({"if": "false"}))
        self.rejected(lambda w: next(
            step for step in w["jobs"]["web-build"]["steps"]
            if step.get("run") == "pnpm test"
        ).update(run="pnpm test || true"))

    def test_failed_validation_cannot_publish_images(self):
        for condition in ("always()", "failure()", "true"):
            with self.subTest(condition=condition):
                self.rejected_publication(lambda images, _: images["jobs"]["build"].update(
                    {"if": condition}))
        self.rejected_publication(lambda images, _: images["jobs"]["validation"].update(
            {"continue-on-error": "true"}))
        self.rejected_publication(lambda images, _: images["jobs"]["build"]["steps"][0].update(
            {"if": "false"}))

    def test_security_validation_cannot_fail_softly(self):
        self.rejected_publication(lambda _, security: security["jobs"]["deny"].update(
            {"continue-on-error": "true"}))
        self.rejected_publication(lambda _, security: security["jobs"]["deny"]["steps"][-1].update(
            {"continue-on-error": "true"}))

    def test_audit_exception_cannot_be_supplied_by_the_caller(self):
        self.rejected_publication(lambda _, security: security["on"].update(
            workflow_call={"inputs": {"audit_scope": {"type": "string"}}}))
        self.rejected_publication(lambda _, security: security["jobs"]["deny"]["steps"][1].update(
            env={"CHAT_AUDIT_SCOPE": "main-images"}))

    def test_audit_checks_cannot_use_an_unlocked_or_reduced_graph(self):
        for arguments in ("--all-features", "--locked --exclude curve25519-dalek"):
            with self.subTest(arguments=arguments):
                self.rejected_publication(lambda _, security: security["jobs"]["deny"]["steps"][-1]["with"].update(
                    arguments=arguments))

    def test_prerelease_cannot_bypass_audit(self):
        for change in (
            lambda r: r["jobs"]["release"].pop("needs"),
            lambda r: r["jobs"]["release"].update({"if": "always()"}),
            lambda r: r["jobs"]["release"]["steps"][0]["with"].update(ref="main"),
            lambda r: r["jobs"]["dependency-audit"].update({"continue-on-error": "true"}),
        ):
            release = deepcopy(self.release)
            change(release)
            with self.assertRaises(AssertionError):
                validate_release(release)

    def test_image_build_missing_validation(self):
        self.rejected_publication(lambda images, _: images["jobs"]["build"].pop("needs"))

    def test_validation_cannot_write_packages(self):
        self.rejected_publication(lambda images, _: images["jobs"]["validation"]["permissions"].update(
            packages="write"))

    def test_no_standalone_security_pr(self):
        self.rejected_publication(lambda _, security: security["on"].update(pull_request=""))

    def test_security_is_read_only(self):
        self.rejected_publication(lambda _, security: security["permissions"].update(
            packages="write"))
        self.rejected_publication(lambda _, security: security["jobs"]["deny"].update(
            permissions={"contents": "write"}))

    def test_security_retains_daily_and_manual_runs(self):
        for trigger in ("schedule", "workflow_dispatch", "workflow_call"):
            with self.subTest(trigger=trigger):
                self.rejected_publication(lambda _, security: security["on"].pop(trigger))


class AuditRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.route = staticmethod(runpy.run_path(str(ROOT / "scripts/ci/select-dependency-audit.py"))["audit_scope"])

    main = "refs/heads/main"
    repo = "hype-armor/chat"

    def context(self, name, event_name, event):
        return dict(event_name=event_name, ref=self.main, repository=self.repo, event=event,
                    workflow_ref=f"{self.repo}/.github/workflows/{name}.yml@{self.main}")

    def test_pr_validation_retains_existing_scope(self):
        for action in ("opened", "synchronize", "reopened", "closed", "edited"):
            with self.subTest(action=action):
                event = self.context("ci", "pull_request", {"action": action})
                event.update(ref="refs/pull/123/merge",
                             workflow_ref=f"{self.repo}/.github/workflows/ci.yml@refs/pull/123/merge")
                self.assertEqual(self.route(**event),
                                 "pr-validation" if action in ("opened", "synchronize", "reopened") else "strict")

    def test_images_only_accepts_non_deletion_push_via_main_images(self):
        main_push = self.context("images", "push", {"ref": self.main, "deleted": False})
        self.assertEqual(self.route(**main_push), "main-images")
        for override in (
            {"event_name": "schedule"}, {"event_name": "workflow_dispatch"},
            {"event_name": "workflow_call"}, {"ref": "refs/tags/v1.0.0"},
            {"ref": "refs/heads/feature"},
            {"workflow_ref": f"{self.repo}/.github/workflows/ci.yml@{self.main}"},
            {"workflow_ref": f"{self.repo}/.github/workflows/images.yml@refs/tags/v1.0.0"},
            {"repository": "fork/chat"}, {"event": {"ref": self.main}},
            {"event": {"ref": self.main, "deleted": True}},
            {"event": {"ref": self.main, "deleted": "false"}},
            {"event": {"ref": "refs/tags/v1.0.0", "deleted": False}},
            {"event": []},
        ):
            with self.subTest(override=override):
                self.assertEqual(self.route(**(main_push | override)), "strict")

    def test_release_only_accepts_merged_main_pr_via_main_release(self):
        merged = {"action": "closed", "pull_request": {"merged": True, "base": {"ref": "main"}}}
        main_close = self.context("release", "pull_request", merged)
        self.assertEqual(self.route(**main_close), "main-prerelease")
        for override in (
            {"event_name": "pull_request_target"}, {"ref": "refs/pull/123/merge"},
            {"workflow_ref": f"{self.repo}/.github/workflows/ci.yml@{self.main}"},
            {"repository": "fork/chat"}, {"event": merged | {"action": "opened"}},
            {"event": {"action": "closed"}},
            {"event": merged | {"pull_request": {"merged": False, "base": {"ref": "main"}}}},
            {"event": merged | {"pull_request": {"merged": "true", "base": {"ref": "main"}}}},
            {"event": merged | {"pull_request": {"merged": True}}},
            {"event": merged | {"pull_request": {"merged": True, "base": {"ref": "feature"}}}},
        ):
            with self.subTest(override=override):
                self.assertEqual(self.route(**(main_close | override)), "strict")


class AuditPolicyTests(unittest.TestCase):
    registry = "registry+https://github.com/rust-lang/crates.io-index"
    checksum = "97fb8b7c4503de7d6ae7b42ab72a5a59857b4c937ec27a3d4539dba95b5ab2be"
    before_expiry = date(2026, 12, 31)

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.workspace = Path(tmp.name)
        self.strict = self.workspace / "deny.toml"
        self.strict.write_bytes((ROOT / "deny.toml").read_bytes())
        self.toolchain = self.workspace / "rust-toolchain.toml"
        self.toolchain.write_text('[toolchain]\nchannel = "stable"\n')
        self.cargo_config = self.workspace / ".cargo/config.toml"
        self.cargo_config.parent.mkdir()
        self.cargo_config.write_text(
            "[target.wasm32-unknown-unknown]\n"
            "rustflags = ['--cfg', 'getrandom_backend=\"wasm_js\"']\n"
        )
        self.lock = self.workspace / "Cargo.lock"
        self.lock_versions(("4.1.3", self.registry))
        selector = runpy.run_path(str(ROOT / "scripts/ci/select-dependency-audit.py"))
        self.select = selector["select_policy"]
        self.recipes = selector["PUBLICATION_RECIPES"]
        self.scopes = ("pr-validation", "main-images", "main-prerelease")
        for name in set().union(*(files.keys() for files in self.recipes.values())):
            destination = self.workspace / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes((ROOT / name).read_bytes())

    def lock_versions(self, *versions):
        self.lock.write_text(
            'version = 4\n\n[[package]]\nname = "other"\nversion = "1.0.0"\n' + "".join(
                f'\n[[package]]\nname = "curve25519-dalek"\nversion = "{version}"\n'
                f'source = "{source}"\nchecksum = "{self.checksum}"\n'
                for version, source in versions
            )
        )

    def assert_strict(self):
        for scope in self.scopes:
            with self.subTest(scope=scope):
                self.assertEqual(self.select(self.workspace, scope, self.before_expiry), self.strict)
        self.assertFalse((self.workspace / ".deny-temporary-audit.toml").exists())

    def test_each_reviewed_scope_adds_only_one_advisory_and_logs_it(self):
        baseline = self.strict.read_bytes()
        for scope in self.scopes:
            with self.subTest(scope=scope):
                warning = StringIO()
                with redirect_stdout(warning):
                    selected = self.select(self.workspace, scope, self.before_expiry)
                self.assertNotEqual(selected, self.strict)
                self.assertEqual(self.strict.read_bytes(), baseline)
                policy = tomllib.loads(selected.read_text())
                exception = policy["advisories"]["ignore"].pop(0)
                self.assertEqual(exception["id"], "RUSTSEC-2026-0620")
                self.assertIn("#295", exception["reason"])
                self.assertEqual(policy, tomllib.loads(baseline.decode()))
                for text in ("::warning", scope, "RUSTSEC-2026-0620", "4.1.3", "2027-01-01", "#295"):
                    self.assertIn(text, warning.getvalue())
                selected.unlink()

    def test_out_of_scope_and_expired_runs_are_strict(self):
        for scope in ("strict", "", "version-tag", "daily", "manual", "true"):
            self.assertEqual(self.select(self.workspace, scope, self.before_expiry), self.strict)
        for scope in self.scopes:
            self.assertEqual(self.select(self.workspace, scope, date(2027, 1, 1)), self.strict)
        self.assertFalse((self.workspace / ".deny-temporary-audit.toml").exists())

    def test_changed_publication_recipes_are_strict(self):
        for scope, files in self.recipes.items():
            for name in files:
                with self.subTest(scope=scope, name=name):
                    path = self.workspace / name
                    baseline = path.read_bytes()
                    path.write_bytes(baseline + b"\n")
                    self.assertEqual(self.select(self.workspace, scope, self.before_expiry), self.strict)
                    path.write_bytes(baseline)
        override = self.workspace / "deploy/docker/web.Dockerfile.dockerignore"
        override.write_text(".cargo/\n")
        self.assertEqual(self.select(self.workspace, "main-images", self.before_expiry), self.strict)

    def test_added_cargo_build_script_is_strict(self):
        (self.workspace / "crates/chat-core/build.rs").write_text("fn main() {}\n")
        for scope in self.recipes:
            with self.subTest(scope=scope):
                self.assertEqual(self.select(self.workspace, scope, self.before_expiry), self.strict)

    def test_changed_lock_or_nightly_is_strict(self):
        for versions in ((), (("5.1.0", self.registry),), (("4.1.2", self.registry),),
                         (("4.1.3", "git+https://example.test/dalek"),),
                         (("4.1.3", self.registry), ("5.0.0", self.registry))):
            with self.subTest(versions=versions):
                self.lock_versions(*versions)
                self.assert_strict()
        self.lock_versions(("4.1.3", self.registry))
        self.lock.write_text(self.lock.read_text().replace(self.checksum, "0" * 64))
        self.assert_strict()
        self.lock_versions(("4.1.3", self.registry))
        self.toolchain.write_text('[toolchain]\nchannel = "nightly"\n')
        self.assert_strict()

    def test_legacy_toolchain_and_cargo_files_are_strict(self):
        for name, text in (("rust-toolchain", "nightly\n"),
                           (".cargo/config", '[env]\nRUSTC_BOOTSTRAP = "1"\n')):
            with self.subTest(name=name):
                override = self.workspace / name
                override.write_text(text)
                self.assert_strict()
                override.unlink()

    def test_changed_cargo_source_is_strict(self):
        self.cargo_config.write_text(self.cargo_config.read_text() +
                                     '\n[source.crates-io]\nreplace-with = "test-mirror"\n')
        self.assert_strict()

    def test_malformed_lock_and_global_advisory_ignore_fail_closed(self):
        self.lock.write_text("[[bad TOML\n")
        with self.assertRaises(tomllib.TOMLDecodeError):
            self.select(self.workspace, "pr-validation", self.before_expiry)
        self.strict.write_text(self.strict.read_text().replace(
            "ignore = [", 'ignore = ["RUSTSEC-2026-0620",', 1,
        ))
        with self.assertRaisesRegex(SystemExit, "must not be ignored by the strict audit"):
            self.select(self.workspace, "strict", self.before_expiry)
        self.assertFalse((self.workspace / ".deny-temporary-audit.toml").exists())

    def test_stable_release_toolchain_guard(self):
        def tool(name, version):
            path = self.workspace / name
            path.write_text(f"#!/bin/sh\nprintf '%s\\n' '{name} {version}'\n")
            path.chmod(0o700)

        def check(**env):
            return run(["bash", str(ROOT / "scripts/ci/check-stable-release-rust.sh")],
                       env={"PATH": f"{self.workspace}:/usr/bin:/bin", **env},
                       capture_output=True, text=True)

        tool("rustc", "1.99.0 (test)")
        tool("cargo", "1.99.0 (test)")
        self.assertEqual(check().returncode, 0)
        for override in ("RUSTC_BOOTSTRAP", "RUSTC_WRAPPER", "CARGO_BUILD_RUSTC"):
            with self.subTest(override=override):
                result = check(**{override: "1"})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(override, result.stderr)
        for name in ("rustc", "cargo"):
            for suffix in ("-nightly", "-beta.1", "-dev"):
                with self.subTest(name=name, suffix=suffix):
                    tool(name, "1.99.0" + suffix + " (test)")
                    self.assertNotEqual(check().returncode, 0)
            tool(name, "1.99.0 (test)")


class ActivityGraphTests(unittest.TestCase):
    def setUp(self):
        self.workflow = yaml.load(
            (WORKFLOWS / "activity-validation.yml").read_text(), Loader=yaml.BaseLoader,
        )

    def test_activity_validation_is_gated_and_read_only(self):
        validate_activity(self.workflow)

    def test_activity_validation_cannot_bypass_checks(self):
        for name in ("release-web", "webkit"):
            with self.subTest(job=name), self.assertRaises(AssertionError):
                workflow = deepcopy(self.workflow)
                workflow["jobs"][name].pop("needs")
                validate_activity(workflow)

    def test_activity_validation_cannot_run_on_main_or_write(self):
        for field in ("branch", "permissions"):
            with self.subTest(field=field), self.assertRaises(AssertionError):
                workflow = deepcopy(self.workflow)
                if field == "branch":
                    workflow["on"]["push"]["branches"] = ["main"]
                else:
                    workflow["permissions"]["contents"] = "write"
                validate_activity(workflow)


if __name__ == "__main__":
    unittest.main()
