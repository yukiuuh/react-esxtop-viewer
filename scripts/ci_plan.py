"""Choose checks for the PR merge tree, never from the PR title or branch."""

import json
import os
import re
import subprocess

FULL = {"web", "desktop", "compare"}
SUITES = {
    "all": FULL | {"runtime"},
    "release": {"web", "desktop", "smoke", "runtime"},
    **{job: {job} for job in ("web", "desktop", "compare", "smoke", "runtime")},
}


def npm_checks(before, after):
    old, new = json.loads(before), json.loads(after)
    checks = {"web"}
    changed = False
    for section in ("dependencies", "devDependencies"):
        a, b = old.pop(section, {}), new.pop(section, {})
        if a.keys() != b.keys():
            return FULL
        for name in a:
            if a[name] == b[name]:
                continue
            changed = True
            if name.startswith("@tauri-apps/") or name == "plotly.js-strict-dist-min":
                checks.add("desktop")
            elif section == "dependencies":
                checks.add("compare")
            elif name in ("tsx", "@playwright/test"):
                checks.add("smoke")
            elif not name.startswith("@types/") and name not in ("fflate", "vitest"):
                return FULL
    if not changed or old != new:
        return FULL
    if "compare" in checks:
        checks.discard("smoke")
    return checks


def pr_checks(paths, bot, versions):
    paths = {p for p in paths if not p.startswith("docs/") and not p.endswith(".md")}
    if not paths:
        return set()
    runtime = {"runtime"} if any(
        p in {"Dockerfile", ".dockerignore", "scripts/check-runtime.sh"} or p.startswith("nginx/")
        for p in paths
    ) else set()
    if bot:
        if "package.json" in paths and paths <= {"package.json", "yarn.lock"}:
            return npm_checks(*versions("package.json"))
        if paths <= {"src-tauri/Cargo.toml", "src-tauri/Cargo.lock"}:
            return {"desktop"}
        if paths <= {"wasm-csv/Cargo.toml", "wasm-csv/Cargo.lock"}:
            return {"web", "compare"}
        if paths == {"Dockerfile"}:
            old, new = versions("Dockerfile")
            for image in ("nginx", "node", "rust"):
                pattern = rf"^FROM {image}[:@]\S+ "
                a, b = (re.subn(pattern, "FROM ", text, flags=re.M) for text in (old, new))
                if a == b and a[1] == 1:
                    return {"runtime"} if image == "nginx" else {"runtime", "web"}
        if paths == {".github/workflows/tauri.yml"}:
            return {"desktop"}
        if paths == {".github/workflows/web.yml"}:
            return {"web"}
        if paths == {".github/workflows/performance.yml"}:
            return {"compare"}
    return FULL | runtime


def git(*args):
    return subprocess.check_output(["git", *args]).decode()


def select(event, ref, suite):
    if event == "pull_request":
        base = os.environ["BASE"]
        paths = git("diff", "--no-renames", "--name-only", "-z", base, "HEAD").split("\0")

        def versions(path):
            return git("show", f"{base}:{path}"), git("show", f"HEAD:{path}")

        return pr_checks(set(paths) - {""}, os.environ["AUTHOR"] == "dependabot[bot]", versions)
    if event == "schedule":
        return {"smoke"}
    if event == "push":
        return SUITES["release" if ref.startswith("refs/tags/v") else "web"]
    if event == "workflow_dispatch":
        return SUITES[suite]
    raise ValueError(event)


if __name__ == "__main__":
    jobs = select(os.environ["GITHUB_EVENT_NAME"], os.environ["GITHUB_REF"], os.getenv("SUITE"))
    print("Selected checks:", "security", *sorted(jobs))
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        for job in sorted(jobs):
            print(f"{job}=true", file=output)
