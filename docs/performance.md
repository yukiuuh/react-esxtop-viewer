# Performance history

This project measures the checked-in real-data fixture with Chromium in the Docker reference
profile. `perf/baselines/initial.json` is the immutable starting point for cumulative comparisons;
`perf/baselines/previous.json` tracks the immediately preceding implementation commit. Both were
created from the same formal Commit 1 run.

## Reference methodology

- Fixture: `aed77252812e19b4e46736243a3a7d9814d97be610276e0028860c6c409ea431`,
  91,502,707 bytes, 100 rows, and 128,957 fields.
- Container: Debian GNU/Linux 12 (bookworm), Intel Xeon Gold 6140, 8 logical CPUs, 12 GiB
  memory, and 2 GiB shared memory. All three resource values are recorded and checked before a
  formal run.
- Runtime: Node.js 24.4.1 and Chrome for Testing 151.0.7922.34 through Playwright 1.62.1,
  headless with `--enable-precise-memory-info`.
- Provenance: each run embeds a unique build identity, verifies that identity in the served app,
  and records the production artifact SHA-256. Formal reports require an explicit revision label.
- Each scenario has one unreported warm-up. R1, R2, R6, R7, and R8 have five measured runs;
  R3, R4, R5, and R9 have ten.
- Statistics are min, median, max, median absolute deviation (MAD), and nearest-rank p95.
- R2 copies the fixture to two temporary paths with distinct names before each run and removes
  those copies afterward.
- Long tasks come from Chromium's `PerformanceObserver`. A task is assigned to the load or chart
  interval with which it overlaps; chart wins when intervals overlap.
- `heap.peak.bytes` is the maximum Chromium main-thread `usedJSHeapSize` at explicit checkpoints.
  `heap.totalPeak.bytes` is a whole-container cgroup `memory.current` peak sampled every 25 ms; it
  is an operational proxy that also includes Chromium subprocesses, Vite, and the runner, not a
  JavaScript heap measurement.
- Worker concurrency is the maximum active parser Worker count observed across all measured
  scenarios. It is an outcome, not a compatibility input: queue profiles intentionally change it
  and enforce the global observed maximum directly; the formal guard cross-checks it against the
  raw `worker.active.count` samples. The initial value is 2.
- R9 records `chart.export.durationMs` inside the chart integration and
  `chart.export.total.durationMs` from invocation through the completed browser download.
- The initial `chart.listener` counter tracks the lifecycle of the application's Plotly
  `onAfterPlot` integration registration. Commit 8 replaces this bookkeeping boundary with the
  centralized adapter's actual registration lifecycle; it does not claim to count Plotly's
  private internal listeners.
- Commit 1 ran the type-hole scanner in audit mode and recorded 14 findings. Commit 2 changes this
  to an enforcing zero-finding gate.

Run the formal profile with:

```bash
docker compose -f compose.yaml -f compose.perf.yaml run --rm \
  -e PERF_REVISION=commit-sha-or-label workspace \
  yarn perf:real \
  --budget-profile standard \
  --output .perf/after.json
```

Choose the budget profile by implementation commit:

| Commits   | Profile        | Purpose                                                                                           |
| --------- | -------------- | ------------------------------------------------------------------------------------------------- |
| 1-3, 9-10 | `standard`     | Shared load, heap, long-task, chart, and retained-heap regression gates                           |
| 4         | `cancellation` | Standard regression gates plus session ownership, abort latency, and post-clear cleanup           |
| 5         | `queue`        | Single-worker limit, R2 whole-container peak reduction, cancellation ownership, and abort latency |
| 6         | `column`       | Transferred column-store memory, bytes, conversion, and load gates                                |
| 7         | `tree`         | Indexed field-tree build improvement and heap guard                                               |
| 8         | `plotly`       | Rendering, listener lifecycle, and repeated-cycle retained heap                                   |

`perf:compare` uses the profile recorded in the current report by default. Pass
`--profile PROFILE` only when intentionally overriding it. The `all` profile
combines every rule and is intended for a cumulative comparison against
`initial.json`, not for updating each adjacent-commit baseline.

## Results

Load and Plotly values are medians. Peak heap, maximum long task, and retained heap are maxima.
Durations are milliseconds and heap values are bytes.

| Commit                                                              | Fixture        | Load median | Peak heap | Max long task | Leaf after-plot | Group after-plot | Retained heap |
| ------------------------------------------------------------------- | -------------- | ----------: | --------: | ------------: | --------------: | ---------------: | ------------: |
| `test(perf): establish real-data verification and baseline`         | `aed77252812e` |    19700.60 | 416001756 |          7897 |         1471.75 |          1706.55 |     168820564 |
| `refactor(types): eliminate type holes and define exact boundaries` | `aed77252812e` |    18461.30 | 404653042 |          7725 |         1286.55 |          1547.20 |     168825295 |
| `fix(state): stabilize filtering and dataset identity`              | `aed77252812e` |    15930.00 | 414467669 |          6548 |         1215.70 |          1494.95 |     168842205 |
| `fix(load): add session ownership and cancellation`                 | `aed77252812e` |    15699.90 | 415062684 |          6355 |         1188.55 |          1560.10 |     168862327 |

The machine-readable baseline contains every R1-R9 metric and all raw samples. The immutable
initial baseline SHA-256 is
`aa41934b805d25d235ca33e39f4a757c62d86d802dc9512af7cfbad4f6b33a68`; the previous baseline
SHA-256 is `5f8ee5bf5f51f1463f7098a40b25538e60261ce471e72b98d79037d47b003701`.
