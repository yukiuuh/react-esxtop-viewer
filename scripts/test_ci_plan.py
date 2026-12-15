import json
import unittest

from ci_plan import FULL, pr_checks, select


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
