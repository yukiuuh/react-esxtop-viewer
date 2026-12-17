import json
import unittest

from ci_plan import ALL, DESKTOP, FRONTEND, expected_results, pr_checks, select, verify_results


class PlanTests(unittest.TestCase):
    def test_paths(self):
        for path, jobs in {
            "docs/example.png": set(),
            "README.md": set(),
            "nginx/default.conf": {"runtime"},
            "compose.yaml": {"web"},
            ".devcontainer/devcontainer.json": {"web"},
            "tests/time-slice.spec.ts": {"web"},
            "src/chartLayout.test.ts": {"web"},
            "src/App.tsx": {"web", "desktop", "smoke"},
            "src/chartLayout.ts": FRONTEND,
            "src/parsers/bodyWorker.ts": FRONTEND,
            "src/MultiFileMetricBrowser.tsx": FRONTEND,
            "wasm-csv/Cargo.lock": FRONTEND,
            "src-tauri/Cargo.lock": DESKTOP,
            "src-tauri/tauri.conf.json": DESKTOP | {"web", "runtime"},
            "scripts/desktop-e2e.ts": {"desktop"},
            ".github/workflows/tauri.yml": DESKTOP,
            "perf/scenarios.ts": {"web", "compare"},
            ".github/workflows/performance.yml": {"compare"},
            "yarn.lock": ALL,
            "scripts/ci_plan.py": ALL,
            "new-build-input": ALL,
        }.items():
            with self.subTest(path=path):
                self.assertEqual(pr_checks({path}, None), jobs)

    def test_mixed_changes(self):
        paths = {"src/App.tsx", "nginx/default.conf", "README.md"}
        self.assertEqual(pr_checks(paths, None), {"runtime", "web", "desktop", "smoke"})
        self.assertEqual(pr_checks(paths | {"src/chartLayout.ts"}, None), FRONTEND | {"runtime"})
        self.assertEqual(pr_checks(paths | {"src-tauri/src/lib.rs", "wasm-csv/src/lib.rs"}, None), ALL)

    def test_container_changes(self):
        old = "FROM rust:1 AS csv-wasm\nFROM node:24 AS dependencies\nFROM nginx:1 AS runtime"
        def checks(new, *extra):
            return pr_checks({"Dockerfile", *extra}, lambda _: (old, new))

        self.assertEqual(checks(old.replace("nginx:1", "nginx:2")), {"runtime"})
        self.assertEqual(checks(old.replace("rust:1", "rust:2")), {"web", "runtime", "smoke"})
        node = old.replace("node:24", "node:26").replace("FROM nginx", "RUN install-corepack\nFROM nginx")
        self.assertEqual(checks(node, "compose.yaml", ".devcontainer/devcontainer.json"),
                         {"runtime", "web"})
        self.assertEqual(checks(node, "src/App.tsx"), {"runtime", "web", "desktop", "smoke"})

    def test_grouped_updates(self):
        def jobs(runtime=(), dev=(), extra=()):
            def manifest(version):
                return json.dumps({"dependencies": dict.fromkeys(runtime, version),
                                   "devDependencies": dict.fromkeys(dev, version)})
            return pr_checks({"package.json", "yarn.lock", *extra},
                             lambda _: (manifest("1"), manifest("2")))

        self.assertEqual(jobs(dev=["@types/react", "vitest"]), {"web"})
        self.assertEqual(jobs(dev=["@playwright/test"]), {"web", "smoke"})
        self.assertEqual(jobs(["react"], ["tsx"]), FRONTEND)
        self.assertEqual(jobs(["@tauri-apps/api"]), DESKTOP | {"web"})
        self.assertEqual(jobs(["plotly.js-dist-min", "plotly.js-strict-dist-min"],
                              extra=["src/chartLayout.ts", "src/chartLayout.test.ts"]), FRONTEND)
        self.assertEqual(jobs(dev=["vite"]), FRONTEND)
        self.assertEqual(pr_checks({"package.json"}, lambda _: ('{}', '{"scripts":{}}')), ALL)

    def test_triggers(self):
        self.assertEqual(select("push", "refs/heads/main", None), set())
        self.assertEqual(select("push", "refs/tags/v0.5.0", None),
                         {"desktop", "macos", "web", "runtime", "smoke"})
        self.assertEqual(select("schedule", "", None), {"desktop", "macos", "smoke"})
        self.assertEqual(select("workflow_dispatch", "", "all"), ALL)
        self.assertEqual(select("workflow_dispatch", "", "desktop"), DESKTOP)
        for suite in ("web", "compare", "runtime", "smoke"):
            self.assertEqual(select("workflow_dispatch", "", suite), {suite})


class RequiredChecksTests(unittest.TestCase):
    def test_only_planned_skips_are_allowed(self):
        for jobs in (set(), {"runtime"}, {"web", "smoke"}, {"desktop"}, FRONTEND, ALL):
            expected = expected_results(jobs)
            needs = {name: {"result": value} for name, value in expected.items()}
            needs["plan"]["outputs"] = {"expected": json.dumps(expected)}
            verify_results(needs)
            for name, job in needs.items():
                for result in ("failure", "cancelled", "skipped", "success"):
                    if result != job["result"]:
                        with self.subTest(jobs=jobs, name=name, result=result):
                            with self.assertRaises(SystemExit):
                                verify_results({**needs, name: {**job, "result": result}})

    def test_missing_results_or_plan(self):
        with self.assertRaises(KeyError):
            verify_results({"plan": {"outputs": {}}})
        with self.assertRaises(SystemExit):
            verify_results({"plan": {"result": "success", "outputs": {
                "expected": json.dumps(expected_results(FRONTEND))
            }}})

    def test_required_jobs(self):
        for selection in (set(), {"smoke"}, {"compare"}):
            results = expected_results(selection)
            self.assertEqual(results["security"], "success")
            self.assertEqual(results["plan"], "success")
            self.assertEqual(results["performance"], "success" if selection else "skipped")
        for selection in ({"unknown"}, {"smoke", "compare"}):
            with self.assertRaises(ValueError):
                expected_results(selection)
