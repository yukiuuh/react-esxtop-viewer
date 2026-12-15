import { pathToFileURL } from "node:url";
import { findCompatibilityIssues } from "./compare";
import { findMetric, findScenario, readPerfReport } from "./report";
import {
  PERF_SCENARIO_IDS,
  type PerfMetricKey,
  type PerfRunReport,
  type PerfScenarioId,
} from "./types";

const metrics: Record<PerfScenarioId, readonly PerfMetricKey[]> = {
  R1: ["load.session.durationMs", "heap.totalPeak.bytes"],
  R2: ["load.total.durationMs", "heap.totalPeak.bytes"],
  R3: ["chart.afterPlot.durationMs"],
  R4: ["chart.afterPlot.durationMs"],
  R5: ["tree.filter.durationMs", "tree.flatten.durationMs"],
  R6: ["load.abort.durationMs"],
  R7: ["dataset.clear.durationMs", "heap.retained.bytes"],
  R8: ["heap.retained.bytes"],
};

const change = (before: number | undefined, after: number | undefined) => {
  if (!before || after === undefined) return "—";
  const percent = ((after / before - 1) * 100).toFixed(1);
  return (percent === "-0.0" ? "0.0" : percent) + "%";
};

function parserSummary(base: PerfRunReport | null, current: PerfRunReport): string[] {
  const lines = [
    "### CSV imports",
    "",
    "| Scenario | Metric | Base TS | Base WASM | Candidate TS | Candidate WASM |",
    "|---|---|---:|---:|---:|---:|",
  ];
  const tsBase = base?.parserComparison?.defaultParser === "ts-only";
  const columns = [
    ...(base ? ["TS change", tsBase ? "Base TS → candidate WASM" : "WASM change"] : []),
    "Candidate TS → WASM",
  ];
  const changes = [
    "",
    `| Scenario | Metric | ${columns.join(" | ")} |`,
    "|---|---|" + "---:|".repeat(columns.length),
  ];
  for (const id of ["R1", "R2"] as const) {
    const row = (report: PerfRunReport | null, parser: "js" | "wasm") => {
      if (!report?.parserComparison) return;
      const { defaultParser, typescript } = report.parserComparison;
      if (defaultParser === "ts-only" && parser === "wasm") return;
      const source = parser === "js" && defaultParser === "wasm" ? typescript : report.scenarios;
      return source.find((s) => s.id === id);
    };
    const variants = [row(base, "js"), row(base, "wasm"), row(current, "js"), row(current, "wasm")];
    for (const [label, key, scale] of [
      ["Load ms", id === "R1" ? "load.session.durationMs" : "load.total.durationMs", 1],
      ["Numeric parse ms", "worker.numeric.durationMs", 1],
      ["Peak MiB", "heap.totalPeak.bytes", 2 ** 20],
      ["Transfer MiB", "worker.transfer.bytes", 2 ** 20],
    ] as const) {
      const values = variants.map((s) => {
        const value = s?.metrics.find((m) => m.key === key)?.statistics.median;
        return value === undefined ? undefined : value / scale;
      });
      const [bt, bw, ct, cw] = values;
      const deltas = [
        ...(base ? [change(bt, ct), change(tsBase ? bt : bw, cw)] : []),
        change(ct, cw),
      ];
      lines.push(`| ${id} | ${label} | ${values.map((v) => v?.toFixed(2) ?? "—").join(" | ")} |`);
      changes.push(`| ${id} | ${label} | ${deltas.join(" | ")} |`);
    }
  }
  return [...lines, ...changes, "", "### R3–R8 (default settings)", ""];
}

export function monitoringSummary(base: PerfRunReport | null, current: PerfRunReport): string {
  const issues = base ? findCompatibilityIssues(base, current) : [];
  if (issues.length)
    throw new Error("Incompatible measurements: " + issues.map((i) => i.field).join(", "));
  const lines = [
    "## R1–R8 medians (advisory)",
    "",
    base
      ? `Base \`${base.commit}\` → candidate \`${current.commit}\``
      : `Candidate \`${current.commit}\``,
    "",
    `Chromium ${current.environment.chromiumVersion} · Node ${current.environment.nodeVersion}`,
    "",
    ...(current.parserComparison ? parserSummary(base, current) : []),
    "| Scenario | Metric | Base | Candidate | Change |",
    "|---|---|---:|---:|---:|",
  ];
  for (const id of PERF_SCENARIO_IDS) {
    if (current.parserComparison && (id === "R1" || id === "R2")) continue;
    for (const key of metrics[id]) {
      const before = base ? findMetric(base, id, key)?.statistics.median : undefined;
      const after = findMetric(current, id, key)?.statistics.median;
      if (
        (base && findScenario(base, id) && before === undefined) ||
        (findScenario(current, id) && after === undefined)
      )
        throw new Error(`Missing ${id} ${key}`);
      lines.push(
        `| ${id} | ${key} | ${before?.toFixed(2) ?? "—"} | ${after?.toFixed(2) ?? "—"} | ${change(before, after)} |`,
      );
    }
  }
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [first, second] = process.argv.slice(2);
  if (!first) throw new Error("Expected [base] current report paths");
  const current = await readPerfReport(second ?? first);
  try {
    console.log(monitoringSummary(second ? await readPerfReport(first) : null, current));
  } catch (error) {
    console.log(monitoringSummary(null, current));
    throw error;
  }
}
