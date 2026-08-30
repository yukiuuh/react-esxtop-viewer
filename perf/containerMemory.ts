import { readFile } from "node:fs/promises";

const CGROUP_MEMORY_CURRENT_PATH = "/sys/fs/cgroup/memory.current";
const DEFAULT_SAMPLE_INTERVAL_MS = 25;

const delay = (durationMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, durationMs));

export const readContainerMemoryBytes = async (
  path = CGROUP_MEMORY_CURRENT_PATH,
): Promise<number> => {
  const rawValue = (await readFile(path, "utf8")).trim();
  if (!/^\d+$/u.test(rawValue)) {
    throw new Error(`Invalid cgroup memory.current value: ${rawValue}`);
  }

  const bytes = Number(rawValue);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error(`cgroup memory.current is outside the safe integer range: ${rawValue}`);
  }
  return bytes;
};

export class ContainerMemoryPeakMonitor {
  readonly #sampleIntervalMs: number;
  #active = true;
  #generation = 0;
  #peakBytes = 0;
  #failure: Error | null = null;
  private readonly monitoringLoop: Promise<void>;

  private constructor(sampleIntervalMs: number) {
    this.#sampleIntervalMs = sampleIntervalMs;
    this.monitoringLoop = this.monitor();
  }

  static async start(
    sampleIntervalMs = DEFAULT_SAMPLE_INTERVAL_MS,
  ): Promise<ContainerMemoryPeakMonitor> {
    const monitor = new ContainerMemoryPeakMonitor(sampleIntervalMs);
    await monitor.resetPeak();
    return monitor;
  }

  async resetPeak(): Promise<void> {
    this.throwIfFailed();
    const generation = ++this.#generation;
    const currentBytes = await readContainerMemoryBytes();
    if (generation === this.#generation) {
      this.#peakBytes = currentBytes;
    }
  }

  async stop(): Promise<number> {
    this.#active = false;
    await this.monitoringLoop;
    this.throwIfFailed();
    return this.#peakBytes;
  }

  private async monitor(): Promise<void> {
    while (this.#active) {
      const generation = this.#generation;
      try {
        const currentBytes = await readContainerMemoryBytes();
        if (generation === this.#generation) {
          this.#peakBytes = Math.max(this.#peakBytes, currentBytes);
        }
      } catch (error) {
        this.#failure = error instanceof Error ? error : new Error("cgroup memory sampling failed");
        this.#active = false;
        return;
      }
      await delay(this.#sampleIntervalMs);
    }

    const generation = this.#generation;
    try {
      const currentBytes = await readContainerMemoryBytes();
      if (generation === this.#generation) {
        this.#peakBytes = Math.max(this.#peakBytes, currentBytes);
      }
    } catch (error) {
      this.#failure = error instanceof Error ? error : new Error("cgroup memory sampling failed");
    }
  }

  private throwIfFailed(): void {
    if (this.#failure) throw this.#failure;
  }
}
