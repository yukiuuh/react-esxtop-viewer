import json
import unittest

from ci_plan import FULL, expected_results, pr_checks, select, verify_results


class PlanTests(unittest.TestCase):
    def test_regular_pr(self):
        self.assertEqual(pr_checks({"package.json"}, False, None), FULL)
        self.assertEqual(pr_checks({"src/app.ts", "Dockerfile"}, True, None), FULL | {"runtime"})
        self.assertEqual(pr_checks({"docs/example.png", "README.md"}, False, None), set())

    def test_unknown_changes(self):
        self.assertEqual(pr_checks({"yarn.lock"}, True, None), FULL)
        self.assertEqual(pr_checks({"package.json"}, True, lambda _: ('{}', '{"scripts":{}}')), FULL)

    def test_cargo(self):
        self.assertEqual(pr_checks({"src-tauri/Cargo.lock"}, True, None), {"desktop"})
        self.assertEqual(pr_checks({"wasm-csv/Cargo.lock"}, True, None), {"web", "compare"})
        self.assertEqual(pr_checks({"src-tauri/Cargo.lock", "wasm-csv/Cargo.lock"}, True, None), FULL)

    def test_docker(self):
        for image in ("nginx", "node", "rust"):
            old = f"FROM {image}:1@sha256:a AS stage\nRUN true"
            new = old.replace(":1", ":2")
            self.assertEqual(pr_checks({"Dockerfile"}, True, lambda _: (old, new)),
                             {"runtime"} if image == "nginx" else {"runtime", "web"})
            self.assertEqual(pr_checks({"Dockerfile"}, True, lambda _: (old, new + "x")),
                             FULL | {"runtime"})

    def test_grouped_updates(self):
        def jobs(runtime=(), dev=()):
            def manifest(version):
                return json.dumps({"dependencies": dict.fromkeys(runtime, version),
                                   "devDependencies": dict.fromkeys(dev, version)})
            return pr_checks({"package.json", "yarn.lock"}, True,
                             lambda _: (manifest("1"), manifest("2")))

        self.assertEqual(jobs(dev=["@types/react", "vitest"]), {"web"})
        self.assertEqual(jobs(dev=["@playwright/test", "tsx"]), {"web", "smoke"})
        self.assertEqual(jobs(["react"], ["tsx"]), {"web", "compare"})
        self.assertEqual(jobs(["@tauri-apps/api"]), {"web", "desktop"})
        self.assertEqual(jobs(["plotly.js-dist-min", "plotly.js-strict-dist-min"]), FULL)
        self.assertEqual(jobs(dev=["vite"]), FULL)

    def test_triggers(self):
        self.assertEqual(select("push", "refs/heads/main", None), {"web"})
        self.assertEqual(select("push", "refs/tags/v0.5.0", None),
                         {"desktop", "web", "runtime", "smoke"})
        self.assertEqual(select("schedule", "", None), {"smoke"})
        self.assertEqual(select("workflow_dispatch", "", "all"), FULL | {"runtime"})
        for suite in ("web", "desktop", "compare", "runtime", "smoke"):
            self.assertEqual(select("workflow_dispatch", "", suite), {suite})


class RequiredChecksTests(unittest.TestCase):
    def test_only_planned_skips_are_allowed(self):
        for jobs in (set(), {"runtime"}, {"web", "smoke"}, {"desktop"}, FULL, FULL | {"runtime"}):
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
                "expected": json.dumps(expected_results(FULL))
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
