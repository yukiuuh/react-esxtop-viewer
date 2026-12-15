import { describe, expect, test } from "vite-plus/test";
import {
  assertMetricSummaryIntegrity,
  calculateObservedWorkerConcurrency,
  calculateStatistics,
  createMetricSummary,
  metricUnitForKey,
  parsePerfReport,
} from "./report";
import { PERF_REPORT_SCHEMA_VERSION, PerfRunReport } from "./types";

const serializedReportFixture = (): PerfRunReport => ({
  schemaVersion: PERF_REPORT_SCHEMA_VERSION,
  generatedAt: "2026-08-30T00:00:00.000Z",
  commit: "abc123",
  fixture: { sha256: "fixture", fileSizeBytes: 10, rowCount: 2, fieldCount: 3 },
  environment: {
    profile: "reference-chromium",
    os: "Debian 12",
    cpu: "Reference CPU",
    logicalCpuCount: 8,
    memoryBytes: 12 * 1024 * 1024 * 1024,
    sharedMemoryBytes: 2 * 1024 * 1024 * 1024,
    nodeVersion: "v24.4.1",
    chromiumVersion: "Chromium 151",
    headless: true,
    launchArgs: ["--enable-precise-memory-info"],
  },
  provenance: {
    baseURL: "http://127.0.0.1:4173",
    buildId: "00000000-0000-4000-8000-000000000000",
    buildArtifactSha256: "a".repeat(64),
    revisionSource: "explicit",
  },
  configuration: {
    warmupRuns: 1,
    scenarioRunCounts: {
      R1: 5,
      R2: 5,
      R3: 10,
      R4: 10,
      R5: 10,
      R6: 5,
      R7: 5,
      R8: 5,
    },
    observedWorkerConcurrency: 1,
    budgetProfile: "standard",
  },
  scenarios: [],
  typeHoleAudit: null,
});

describe("performance report statistics", () => {
  test("calculates min, median, max, MAD, and nearest-rank p95", () => {
    const statistics = calculateStatistics(Array.from({ length: 20 }, (_, index) => index + 1));

    expect(statistics).toEqual({
      count: 20,
      min: 1,
      median: 10.5,
      max: 20,
      mad: 5,
      p95: 19,
    });
  });

  test("does not mutate samples while sorting", () => {
    const samples = [9, 1, 5];

    expect(calculateStatistics(samples).median).toBe(5);
    expect(samples).toEqual([9, 1, 5]);
  });

  test("rejects empty and non-finite sample sets", () => {
    expect(() => calculateStatistics([])).toThrow("At least one performance sample");
    expect(() => calculateStatistics([1, Number.NaN])).toThrow("finite numbers");
  });

  test("creates a serializable metric summary", () => {
    const summary = createMetricSummary("load.session.durationMs", "milliseconds", [3, 1, 2]);

    expect(summary.samples).toEqual([3, 1, 2]);
    expect(summary.statistics.median).toBe(2);
  });

  test("derives metric units from strict metric keys", () => {
    expect(metricUnitForKey("load.session.durationMs")).toBe("milliseconds");
    expect(metricUnitForKey("longTask.totalDurationMs")).toBe("milliseconds");
    expect(metricUnitForKey("longTask.load.totalDurationMs")).toBe("milliseconds");
    expect(metricUnitForKey("heap.totalPeak.bytes")).toBe("bytes");
    expect(metricUnitForKey("worker.active.count")).toBe("count");
  });

  test("rejects metric summaries whose unit, sample count, or statistics drift", () => {
    const metric = createMetricSummary("load.session.durationMs", "milliseconds", [1, 2]);

    expect(() => assertMetricSummaryIntegrity("R1", 2, metric)).not.toThrow();
    expect(() => assertMetricSummaryIntegrity("R1", 2, { ...metric, unit: "bytes" })).toThrow(
      "expected milliseconds",
    );
    expect(() => assertMetricSummaryIntegrity("R1", 3, metric)).toThrow("2 samples; expected 3");
    expect(() =>
      assertMetricSummaryIntegrity("R1", 2, {
        ...metric,
        statistics: { ...metric.statistics, median: 99 },
      }),
    ).toThrow("statistics.median");
  });

  test("calculates observed worker concurrency across selected scenarios", () => {
    const scenarios = [
      {
        id: "R1" as const,
        name: "R1",
        warmupRuns: 1,
        measuredRuns: 2,
        metrics: [createMetricSummary("worker.active.count", "count", [1, 1])],
      },
      {
        id: "R2" as const,
        name: "R2",
        warmupRuns: 1,
        measuredRuns: 2,
        metrics: [createMetricSummary("worker.active.count", "count", [1, 2])],
      },
    ];

    expect(calculateObservedWorkerConcurrency(scenarios)).toBe(2);
    expect(calculateObservedWorkerConcurrency(scenarios.slice(0, 1))).toBe(1);
    expect(calculateObservedWorkerConcurrency([])).toBe(0);
  });

  test("parses a structurally valid report", () => {
    const report = serializedReportFixture();

    expect(parsePerfReport(JSON.stringify(report))).toEqual(report);
  });

  test("rejects a report with no environment or fixture identity", () => {
    const incomplete = JSON.stringify({ schemaVersion: PERF_REPORT_SCHEMA_VERSION });
    expect(() => parsePerfReport(incomplete)).toThrow("does not match performance report schema");
  });

  test("rejects a report without shared-memory capacity", () => {
    const report = serializedReportFixture();
    const { sharedMemoryBytes: omittedSharedMemoryBytes, ...environment } = report.environment;
    expect(omittedSharedMemoryBytes).toBeGreaterThan(0);

    expect(() => parsePerfReport(JSON.stringify({ ...report, environment }))).toThrow(
      "does not match performance report schema",
    );
  });

  test("rejects a report without served-build provenance", () => {
    const report = serializedReportFixture();
    const { provenance: omittedProvenance, ...withoutProvenance } = report;
    expect(omittedProvenance.buildArtifactSha256).toHaveLength(64);

    expect(() => parsePerfReport(JSON.stringify(withoutProvenance))).toThrow(
      "does not match performance report schema",
    );
  });
});
