import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { perfCollector, recordObservedLongTask } from "./collector";

afterEach(() => {
  vi.restoreAllMocks();
  perfCollector.reset("test-cleanup");
});

describe("performance collector session accounting", () => {
  test("attributes a delayed long-task entry to the scope interval it overlaps", () => {
    const now = vi.spyOn(performance, "now");
    now.mockReturnValue(100);
    perfCollector.reset("load-session");
    now.mockReturnValue(110);
    perfCollector.beginScope({
      scope: "load",
      sessionId: "load-session",
      datasetId: "sample.csv",
    });
    now.mockReturnValue(160);
    perfCollector.endScope("load", "load-session");

    recordObservedLongTask(120, 20);

    expect(perfCollector.snapshot().longTasks).toEqual([
      {
        startedAtMs: 120,
        durationMs: 20,
        scope: "load",
        sessionId: "load-session",
        datasetId: "sample.csv",
      },
    ]);
  });

  test("does not reintroduce a delayed long task from before reset", () => {
    const now = vi.spyOn(performance, "now");
    now.mockReturnValue(200);
    perfCollector.reset("new-session");

    recordObservedLongTask(100, 50);

    expect(perfCollector.snapshot().longTasks).toEqual([]);
  });

  test("records abort latency when the old session's final worker stops after another reset", () => {
    const now = vi.spyOn(performance, "now");
    now.mockReturnValue(100);
    perfCollector.reset("old-session");
    perfCollector.workerStarted("old-session");
    perfCollector.workerStarted("old-session");

    now.mockReturnValue(200);
    perfCollector.reset("new-session");
    now.mockReturnValue(210);
    perfCollector.requestSessionAbort("old-session");
    now.mockReturnValue(220);
    perfCollector.workerStopped("old-session");
    expect(perfCollector.snapshot().durations.some((sample) => sample.phase === "load.abort")).toBe(
      false,
    );

    now.mockReturnValue(230);
    perfCollector.reset("newest-session");
    now.mockReturnValue(260);
    perfCollector.workerStopped("old-session");

    expect(
      perfCollector.snapshot().durations.filter((sample) => sample.phase === "load.abort"),
    ).toEqual([
      {
        phase: "load.abort",
        startedAtMs: 210,
        durationMs: 50,
        sessionId: "old-session",
      },
    ]);
  });

  test("tracks chart instances independently from listener registrations", () => {
    perfCollector.reset("chart-session");
    perfCollector.chartListenerAdded();
    perfCollector.chartInstanceMounted();
    perfCollector.chartInstanceMounted();

    expect(perfCollector.snapshot().diagnostics).toMatchObject({
      chartListenerCount: 1,
      maxChartListenerCount: 1,
      chartInstanceCount: 2,
      maxChartInstanceCount: 2,
    });

    perfCollector.chartListenerRemoved();
    perfCollector.chartInstanceUnmounted();
    perfCollector.chartInstanceUnmounted();
  });

  test("tracks committed split positions within the active measurement session", () => {
    perfCollector.reset("split-session");
    perfCollector.splitPositionCommitted();

    expect(perfCollector.snapshot().diagnostics.splitPositionCommitCount).toBe(1);

    perfCollector.reset("next-session");
    expect(perfCollector.snapshot().diagnostics.splitPositionCommitCount).toBe(0);
  });

  test("copies dataset commit file names into snapshots", () => {
    const fileNames = ["replacement.csv"];
    perfCollector.reset("replacement-session");
    perfCollector.recordDatasetCommit({
      sessionId: "replacement-session",
      fileNames,
      committedAtMs: 123,
      isActiveSession: true,
    });
    fileNames[0] = "mutated.csv";

    const firstSnapshot = perfCollector.snapshot();
    expect(firstSnapshot.datasetCommits).toEqual([
      {
        sessionId: "replacement-session",
        fileNames: ["replacement.csv"],
        committedAtMs: 123,
        isActiveSession: true,
      },
    ]);

    const snapshotFileNames = firstSnapshot.datasetCommits[0]?.fileNames;
    if (snapshotFileNames) {
      const mutableSnapshotFileNames = [...snapshotFileNames];
      mutableSnapshotFileNames[0] = "snapshot-mutated.csv";
    }
    expect(perfCollector.snapshot().datasetCommits[0]?.fileNames).toEqual(["replacement.csv"]);
  });
});
