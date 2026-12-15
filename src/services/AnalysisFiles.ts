import { createFileNamer } from "../models/fileNames";
import {
  logMemorySnapshotToConsole,
  logPerfSessionToConsole,
  roundMs,
  type FileLoadMetric,
} from "../devPerf";
import { createDatasetSource, type Dataset } from "../models/dataset";
import { nextLoadSessionId } from "../models/loadSession";
import type { CsvImportOptions } from "../parsers/importOptions";
import type { WorkerErrorCode } from "../parsers/workerProtocol";
import { activePerfSessionId, perfCollector, recordPerfDuration } from "../perf/collector";
import { parseStamp } from "../timeSlice";
import { loadFiles, type FileLoadFailure } from "./fileLoadService";
import { formatLoadFailure } from "./loadFailure";
import { formatLoadProgress, type LoadStage } from "./loadProgress";

const causes: Record<WorkerErrorCode, string> = {
  "empty-file": "Empty file",
  "invalid-header": "Invalid CSV header",
  "unsupported-file": "Unsupported file type",
  "read-failed": "File access failed",
  timeout: "Parser timed out",
  aborted: "Interrupted",
  "worker-failed": "Parser failed",
};
const stages: Record<LoadStage, string> = {
  detect: "Checking file",
  "read-header": "Reading header",
  "build-tree": "Building tree",
  "trim-header": "Preparing data",
  "parse-data": "Parsing",
};

export interface AnalysisFile {
  id: string;
  file: File;
  displayName: string;
  phase: "queued" | "loading" | "loaded" | "failed";
  status: string;
  progress?: number | undefined;
  message?: string;
  retryable?: boolean;
  capture?: { start: number; end: number; utc: boolean } | undefined;
}

const queued = ({ id, file, displayName, capture }: AnalysisFile): AnalysisFile => ({
  id,
  file,
  displayName,
  capture,
  phase: "queued",
  status: "Queued",
});

type Session = { id: string; controller: AbortController; current: string };
type View = { files: File[]; datasets: Dataset[] };

function logFailure(
  failure: FileLoadFailure,
  fileCount: number,
  sessionId: string,
  settings: CsvImportOptions,
  started: number,
) {
  const { error, metric, progress } = failure;
  const message = formatLoadFailure(failure, fileCount);
  console.error(
    "[esxtop:csv] Import failed",
    {
      version: import.meta.env.VITE_APP_VERSION,
      sessionId,
      fileName: failure.fileName,
      fileNumber: failure.selectionOrdinal + 1,
      fileCount,
      fileSizeBytes: metric.fileSize,
      code: error.code,
      message: error.message,
      workerStack: error.workerStack,
      stage: progress.stage,
      bytesRead: progress.bytesRead,
      percent: progress.percent,
      fileDurationMs: roundMs(metric.totalDurationMs),
      totalDurationMs: roundMs(performance.now() - started),
      settings,
    },
    failure.originalError,
  );
  perfCollector.recordError(message);
  return message;
}

// Progress updates only change the file list. The chart and export view share
// a separate snapshot of successfully parsed datasets and their original files.
export class AnalysisFiles {
  private entries = new Map<string, AnalysisFile>();
  private data = new Map<string, Dataset>();
  private list: AnalysisFile[] = [];
  private view: View = { files: [], datasets: [] };
  private active: Session | null = null;
  private listeners = new Set<() => void>();
  private frame: number | undefined;
  private dirty = false;
  private nextId = 0;
  constructor(private preferences: CsvImportOptions) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  rows = () => this.list;
  published = () => this.view;

  private flush = () => {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.list = Array.from(this.entries.values());
    if (this.dirty) {
      const files: File[] = [];
      const datasets: Dataset[] = [];
      for (const { file, id } of this.list) {
        let dataset = this.data.get(id);
        if (!dataset) continue;
        // Keep export offsets dense without changing the identity of surviving files.
        if (dataset.source.selectionOrdinal !== files.length) {
          dataset = { ...dataset, source: { ...dataset.source, selectionOrdinal: files.length } };
          this.data.set(id, dataset);
        }
        files.push(file);
        datasets.push(dataset);
      }
      this.view = { files, datasets };
      this.dirty = false;
    }
    this.listeners.forEach((listener) => listener());
  };
  private update(row: AnalysisFile) {
    this.entries.set(row.id, row);
    this.frame ??= requestAnimationFrame(this.flush);
  }
  add(files: readonly File[]) {
    if (!files.length) return;
    const firstLoad = this.nextId === 0;
    const name = createFileNamer(Array.from(this.entries.values(), (row) => row.displayName));
    for (const file of files) {
      const id = createDatasetSource(file, this.nextId++).id;
      this.entries.set(id, {
        id,
        file,
        displayName: name(file.name),
        phase: "queued",
        status: "Queued",
      });
    }
    void this.run(firstLoad);
    this.flush();
  }
  retry(id: string) {
    const row = this.entries.get(id);
    if (!row?.retryable) return;
    this.entries.set(id, queued(row));
    void this.run();
    this.flush();
  }
  reloadPreferences(next: CsvImportOptions) {
    this.preferences = next;
    this.stop();
    for (const [id, row] of this.entries) {
      if (row.phase !== "failed" || row.retryable) this.entries.set(id, queued(row));
    }
    void this.run(true);
    this.flush();
  }
  private stop() {
    if (!this.active) return;
    const { id, controller } = this.active;
    this.active = null;
    perfCollector.requestSessionAbort(id);
    controller.abort();
    perfCollector.endScope("load", id);
  }
  remove(ids: ReadonlySet<string>) {
    if (this.active && ids.has(this.active.current)) this.stop();
    for (const id of ids) {
      this.entries.delete(id);
      if (this.data.delete(id)) this.dirty = true;
    }
    this.flush();
    void this.run();
  }
  clear() {
    const started = performance.now();
    const sessionId = this.active?.id ?? activePerfSessionId();
    this.stop();
    this.entries.clear();
    this.data.clear();
    this.dirty = true;
    this.flush();
    perfCollector.setDatasetCount(0);
    perfCollector.checkpoint({
      checkpoint: "dataset.cleared",
      sessionId,
      metricStoreEstimatedBytes: 0,
      transferBytes: 0,
    });
    recordPerfDuration("dataset.clear", started, { sessionId });
    perfCollector.endScope("chart");
    logMemorySnapshotToConsole("[dev-perf] after clear files");
  }
  dispose() {
    this.stop();
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
  }

  private async run(reset = false) {
    if (this.active) return;
    const batch = Array.from(this.entries.values()).filter((row) => row.phase === "queued");
    if (!batch.length) return;
    const sessionId = nextLoadSessionId();
    const controller = new AbortController();
    const session: Session = { id: sessionId, controller, current: "" };
    this.active = session;
    const settings = this.preferences;
    if (reset) perfCollector.reset(sessionId);
    perfCollector.beginScope({ scope: "load", sessionId });
    perfCollector.checkpoint({ checkpoint: "file.beforeInput", sessionId });
    logMemorySnapshotToConsole("[dev-perf] before loading files");
    const start = performance.now();
    const startedAt = new Date().toISOString();
    const metrics: FileLoadMetric[] = [];
    const results = loadFiles(
      batch.map((row) => row.file),
      {
        ...settings,
        sessionId,
        signal: controller.signal,
        onStart: (i) => {
          const row = batch[i]!;
          if (!this.entries.has(row.id)) return undefined;
          session.current = row.id;
          this.update({ ...row, phase: "loading", status: "Reading file" });
          return { ...createDatasetSource(row.file, i), id: row.id, displayName: row.displayName };
        },
        onProgress: (event) => {
          if (this.active !== session) return;
          const row = this.entries.get(session.current);
          if (!row) return;
          const progress = event.percent === undefined ? undefined : Math.round(event.percent);
          const status = stages[event.stage] + (progress === undefined ? "" : " " + progress + "%");
          this.update({ ...row, progress, status, message: formatLoadProgress(event) });
        },
      },
    );
    try {
      for await (const result of results) {
        if (this.active !== session) return;
        const id = session.current;
        const row = this.entries.get(id);
        if (!row) continue;
        metrics.push(result.metric);
        const file = row.file;
        if (result.status === "success") {
          const { dataset } = result;
          const { metricStore } = dataset;
          const col = metricStore.getColumn(0);
          const capture = {
            start: parseStamp(String(col?.[0])),
            end: parseStamp(String(col?.[metricStore.rowCount - 1])),
            utc: !!dataset.metricField[0]?.includes("(UTC)"),
          };
          this.data.set(id, dataset);
          this.dirty = true;
          this.update({
            id,
            file,
            displayName: row.displayName,
            phase: "loaded",
            status: "Loaded",
            capture,
          });
          perfCollector.recordDatasetCommit({
            sessionId,
            fileNames: [file.name],
            committedAtMs: performance.now(),
            isActiveSession: true,
          });
        } else {
          const code = result.error.code;
          const message = logFailure(result, batch.length, sessionId, settings, start);
          const retryable = !["empty-file", "unsupported-file", "invalid-header"].includes(code);
          this.update({
            id,
            file,
            displayName: row.displayName,
            phase: "failed",
            capture: row.capture,
            retryable,
            status: row.capture ? "Reload failed" : causes[code],
            message: row.capture ? message + " Keeping the previous data." : message,
          });
        }
      }
      logPerfSessionToConsole({
        startedAt,
        totalDurationMs: performance.now() - start,
        files: metrics,
      });
      logMemorySnapshotToConsole("[dev-perf] after load");
    } finally {
      recordPerfDuration("load.session", start, { sessionId });
      perfCollector.endScope("load", sessionId);
      if (this.active === session) {
        this.active = null;
        this.flush();
        void this.run();
      }
    }
  }
}
