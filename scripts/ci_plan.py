"""Choose checks for the PR merge tree, never from the PR title or branch."""

import json
import os
import re
import subprocess
import sys

DESKTOP = {"desktop", "macos"}
FRONTEND = {"web", "desktop", "compare"}
ALL = FRONTEND | {"macos", "runtime"}
SUITES = {
    "all": ALL,
    "release": DESKTOP | {"web", "runtime", "smoke"},
    "desktop": DESKTOP,
    **{job: {job} for job in ("web", "compare", "smoke", "runtime")},
}


def npm_checks(before, after):
    old, new = json.loads(before), json.loads(after)
    checks = {"web"}
    changed = False
    for section in ("dependencies", "devDependencies"):
        a, b = old.pop(section, {}), new.pop(section, {})
        for name in a.keys() | b.keys():
            if a.get(name) == b.get(name):
                continue
            changed = True
            if name.startswith("@tauri-apps/"):
                checks.update(DESKTOP)
            elif section == "dependencies":
                checks.update(FRONTEND)
            elif name in ("tsx", "@playwright/test"):
                checks.add("smoke")
                if name == "tsx":
                    checks.add("desktop")
            elif not name.startswith("@types/") and name not in ("fflate", "vitest"):
                checks.update(FRONTEND)
    # Changes to build scripts, resolutions or package metadata can affect packaging.
    if old != new or not changed:
        return ALL
    return checks


def docker_checks(before, after):
    # Only a change confined to the nginx base image can skip the web build.
    pattern = r"^FROM nginx[:@]\S+ "
    a, b = (re.subn(pattern, "FROM ", text, flags=re.M) for text in (before, after))
    if a == b and a[1] == 1 and before != after:
        return {"runtime"}
    checks = {"web", "runtime"}
    # The csv-wasm build precedes the Node stages.
    if before.partition("FROM node:")[0] != after.partition("FROM node:")[0]:
        checks.add("smoke")
    return checks


def file_checks(path):
    if path.startswith("docs/") or path.endswith(".md") or path in {
        "LICENSE", ".github/dependabot.yml", ".github/workflows/security.yml",
        "scripts/check-version.py",
    }:
        return set()
    if path.startswith("nginx/") or path == "scripts/check-runtime.sh":
        return {"runtime"}
    if path == ".dockerignore":
        return {"web", "runtime"}
    if path == "compose.perf.yaml" or path == ".github/workflows/performance.yml":
        return {"compare"}
    if path.startswith((".devcontainer/", "docker/")) or path == "compose.yaml":
        return {"web"}
    if path == "src-tauri/tauri.conf.json":
        return DESKTOP | {"web", "runtime"}
    if path.startswith("src-tauri/") or path == ".github/workflows/tauri.yml":
        return DESKTOP
    if path == "scripts/desktop-e2e.ts":
        return {"desktop"}
    if path.endswith((".test.ts", ".test.tsx", ".d.ts")):
        return {"web"}
    if path.startswith(("perf/", "src/perf/")) or path == "src/devPerf.ts":
        return {"web", "compare"}
    if path.startswith("tests/fixtures/") or path == "scripts/lib/real-data-fingerprint.ts":
        return {"web", "compare"}
    if path.startswith("tests/") or path in {
        "playwright.config.ts", "scripts/build-budget.ts", "scripts/check-type-holes.ts",
        "scripts/lib/check-csv-zip.ts", "scripts/update-real-fixture.ts",
        ".github/workflows/web.yml", ".prettierignore",
    }:
        return {"web"}
    if path.startswith((
        "wasm-csv/", "src/parsers/", "src/services/", "src/models/", "src/chart",
        "src/adapters/plotly", "src/PerformanceChart", "src/metric", "src/TreeNode",
        "src/MultiFileMetricBrowser", "src/filterDebounce", "src/hooks/useMetricViewPerf",
    )):
        return FRONTEND
    if path.startswith(("src/", "public/")) or path == "index.html":
        return {"web", "desktop", "smoke"}
    # Shared build inputs, CI routing and unknown paths need conservative coverage.
    return ALL


def pr_checks(paths, versions):
    checks = set()
    for path in paths:
        if path == "package.json":
            checks.update(npm_checks(*versions(path)))
        elif path == "yarn.lock" and "package.json" in paths:
            continue
        elif path == "Dockerfile":
            checks.update(docker_checks(*versions(path)))
        else:
            checks.update(file_checks(path))
    if "compare" in checks:
        checks.discard("smoke")
    return checks


def git(*args):
    return subprocess.check_output(["git", *args]).decode()


def select(event, ref, suite):
    if event == "pull_request":
        base = os.environ["BASE"]
        paths = git("diff", "--no-renames", "--name-only", "-z", base, "HEAD").split("\0")

        def versions(path):
            return git("show", f"{base}:{path}"), git("show", f"HEAD:{path}")

        return pr_checks(set(paths) - {""}, versions)
    if event == "schedule":
        return DESKTOP | {"smoke"}
    if event == "push":
        return SUITES["release"] if ref.startswith("refs/tags/v") else set()
    if event == "workflow_dispatch":
        return SUITES[suite]
    raise ValueError(event)


def expected_results(jobs):
    if jobs - (ALL | {"smoke"}) or {"compare", "smoke"} <= jobs:
        raise ValueError(f"Invalid CI selection: {jobs}")
    required = {"plan", "security"} | jobs
    if jobs & {"smoke", "compare"}:
        required.add("performance")
    return {
        name: "success" if name in required else "skipped"
        for name in ("plan", "security", "web", "desktop", "macos", "performance", "runtime")
    }


def verify_results(needs):
    expected = json.loads(needs["plan"]["outputs"]["expected"])
    actual = {name: job["result"] for name, job in needs.items()}
    if actual != expected:
        raise SystemExit(f"PR checks failed. Expected {expected}, got {actual}")


if __name__ == "__main__":
    if sys.argv[1:] == ["--verify"]:
        verify_results(json.loads(os.environ["CI_NEEDS"]))
        sys.exit(0)
    jobs = select(os.environ["GITHUB_EVENT_NAME"], os.environ["GITHUB_REF"], os.getenv("SUITE"))
    print("Selected checks:", "security", *sorted(jobs))
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print("expected=" + json.dumps(expected_results(jobs)), file=output)
        for job in sorted(jobs):
            print(f"{job}=true", file=output)
