import type { PerfCollectorApi } from "./types";

export interface PerformanceMemory {
  readonly usedJSHeapSize: number;
  readonly totalJSHeapSize: number;
  readonly jsHeapSizeLimit: number;
}

declare global {
  interface Performance {
    readonly memory?: PerformanceMemory;
  }

  interface Window {
    __ESXTOP_PERF__?: PerfCollectorApi;
  }
}
