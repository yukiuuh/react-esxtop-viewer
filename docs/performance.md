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
- R3 and R4 measure one initial metric render plus a second metric selection. The second selection
  is reported as `chart.metricSwitch.durationMs`; the existing `chart.afterPlot` metric remains
  scoped to the initial render.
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

| Commits   | Profile        | Purpose                                                                                      |
| --------- | -------------- | -------------------------------------------------------------------------------------------- |
| 1-3, 9-10 | `standard`     | Shared load, heap, long-task, chart, and retained-heap regression gates                      |
| 4         | `cancellation` | Standard regression gates plus session ownership, abort latency, and post-clear cleanup      |
| 5-6       | `column`       | Integrated single-worker queue, transferred column-store memory, exact bytes, and load gates |
| 7         | `tree`         | Indexed field-tree build improvement and heap guard                                          |
| 8         | `plotly`       | Rendering, listener lifecycle, and repeated-cycle retained heap                              |

`perf:compare` uses the profile recorded in the current report by default. Pass
`--profile PROFILE` only when intentionally overriding it. The `all` profile
combines every rule and is intended for a cumulative comparison against
`initial.json`, not for updating each adjacent-commit baseline.

## Results

Load and Plotly values are medians. Peak heap, maximum long task, and retained heap are maxima.
Durations are milliseconds and heap values are bytes.

| Commit                                                                        | Fixture        | Load median | Peak heap | Max long task | Leaf after-plot | Group after-plot | Retained heap |
| ----------------------------------------------------------------------------- | -------------- | ----------: | --------: | ------------: | --------------: | ---------------: | ------------: |
| `test(perf): establish real-data verification and baseline`                   | `aed77252812e` |    19700.60 | 416001756 |          7897 |         1471.75 |          1706.55 |     168820564 |
| `refactor(types): eliminate type holes and define exact boundaries`           | `aed77252812e` |    18461.30 | 404653042 |          7725 |         1286.55 |          1547.20 |     168825295 |
| `fix(state): stabilize filtering and dataset identity`                        | `aed77252812e` |    15930.00 | 414467669 |          6548 |         1215.70 |          1494.95 |     168842205 |
| `fix(load): add session ownership and cancellation`                           | `aed77252812e` |    15699.90 | 415062684 |          6355 |         1188.55 |          1560.10 |     168862327 |
| `perf(parser): queue and transfer lazy column stores`                         | `aed77252812e` |    13154.00 | 158269368 |           853 |          571.85 |           785.00 |     153665560 |
| `perf(tree): index field-tree construction`                                   | `aed77252812e` |    11147.70 | 158274365 |           853 |          580.95 |           759.80 |     153669955 |
| `refactor(chart): centralize Plotly integration and measure actual rendering` | `aed77252812e` |    11161.64 | 158500398 |           840 |          542.50 |           616.50 |      40779417 |
| `fix(ui): make split-pane interaction deterministic and accessible`           | `aed77252812e` |    10310.00 | 156517997 |           791 |          549.90 |           632.20 |      39573092 |
| `perf: optimize schema transfer and preserve chart state`                    | `aed77252812e` |    10658.30 | 194721484 |           698 |          631.10 |           720.50 |      36490168 |

The machine-readable baseline contains every R1-R9 metric and all raw samples. The immutable
initial baseline SHA-256 is
`aa41934b805d25d235ca33e39f4a757c62d86d802dc9512af7cfbad4f6b33a68`; the previous baseline
SHA-256 is `115188183d80621634632641f03f1a86b63c855a70dce13cd833a9e054cdcd86`.

Commit 7 changed sibling lookup from repeated linear scans to a construction-only lazy index. The
real-data tree SHA-256 remained unchanged, while the R1 `worker.buildTree` median fell from
2,557.30 ms to 1,797.30 ms (29.7%). R1 peak heap remained effectively flat at 158,274,365 bytes,
R3/R4 stayed within their 5% rendering budgets, and every measured render retained the exact
1 series / 100 points and 24 series / 2,400 points shapes.

Commit 8 centralizes Plotly component creation, typed conversion, relayout, legend, resize, export,
and actual `plotly_afterplot` completion in one adapter. Selected columns are copied at that final
boundary so Plotly cannot retain the full numeric slab, while raw completion events are correlated
by `datarevision` across rapid metric changes. The marker threshold is 1,000 aggregate points: R3
keeps markers for 100 points and R4 uses lines for 2,400 points. R3/R4 after-plot medians improved
by 6.6% and 18.9% respectively, with exact shapes in every run. Across every R8 run the third
post-GC heap was at most 2.21% above the first, chart listener and instance samples were identical,
and both returned to zero after clear. R9 produced a validated PNG with 1,838.20 ms integration
and 1,859.21 ms end-to-end export medians. The `plotly` adjacent comparison passed all 15 checks;
the cumulative `all` comparison passed all 91 checks.

Commit 9 replaces document-level mouse listeners with an accessible native separator using
Pointer Events, pointer capture, active-pointer ownership, inclusive 10–90% clamping, and
Arrow/Home/End keyboard controls. The grabbed offset is retained so pressing and releasing the
17 px handle without moving does not shift the pane. Every R3 run committed one position and
caused exactly one coalesced Plotly resize after a single-move drag; all runs kept the exact
1 series / 100 points shape. R3 now includes that post-selection resize, so its overall maximum
long task was 1,152 ms; the comparable selection after-plot median was 549.90 ms, 1.4% above the
previous baseline. R4 was 632.20 ms, 2.5% above the previous baseline, with the exact 24 series /
2,400 points shape. R8 listener and instance samples matched and both returned to zero after
clear, while third-cycle retained heap was at most 2.22% above the first cycle. The `standard`
adjacent comparison passed all 12 checks, and the cumulative `all` comparison passed all 97.

The final implementation run keeps that indexed parser path, transfers a compact flat schema for a
new header, reuses the mounted Plotly instance, and records the second selection separately. R1
load median was 10,658.30 ms (3.4% above Commit 9), peak main-thread heap was 194,721,484 bytes,
and maximum load long task was 698 ms. R3/R4 initial after-plot medians were 631.10/720.50 ms;
the second leaf/group selection medians were 629.10/1,008.00 ms. R7 retained heap was 36,490,168
bytes and R8 third-cycle retained heap was 37,344,850 bytes. The cumulative comparison against the
immutable initial baseline passed all 12 checks. The adjacent Commit 9 comparison reported three
intentional trade-off checks for review: flat-schema decoding raises the measured R1 peak heap by
24.41%, while mounted-chart reuse changes the R3/R4 initial render timing by 14.77%/13.97%.

The final implementation keeps Plotly mounted across metric changes. A stable dataset and
series-name signature preserves legend/zoom state; a changed signature applies fresh defaults
without remounting the chart. The parser now counts CSV cells only on the first data row, sends a
flat transferable field-tree schema for new headers, and retains the existing schema-reference
path for duplicate headers. A reference-Docker smoke run recorded
`chart.metricSwitch.durationMs` of 629.10 ms for a leaf switch and 1,008.00 ms for a group switch
in the final formal run.

The canonical bundle report is observational. It records the C9 byte total and delta for review,
but bundle size is not an enforced threshold; build output integrity is still required.

### Commit 5/6 column-store candidate selection

Each candidate used the same production-build procedure, reference environment, and R1/R2 formal
run counts: one warm-up followed by five measured runs. Candidate phase boundaries differ, so
selection uses only end-to-end load, whole-container peak, and long-task metrics.
`worker.prepareTransfer` measures response preparation; delivery through structured clone is
included in `main.receiveWorkerResult`.

| Candidate                             | R1 load median | R2 peak max | R1 long-task max |
| ------------------------------------- | -------------: | ----------: | ---------------: |
| `number[]` then `Float64Array.from()` |       26725.40 |  1765687296 |              913 |
| typed row blocks then transpose       |       11698.30 |  2020917248 |              910 |
| fixed-length column store             |       11807.00 |  1918255104 |              842 |

The `number[]` candidate had the lowest peak. The fixed-length candidate was within 10% of that
minimum (8.64%) and cut R1 load median by 55.8%, so the documented selection rule chooses the
fixed-length column store. Typed blocks were 14.45% above the minimum and were excluded before the
load tie-break. The selected path additionally reuses byte-identical schemas within one load
session and materializes numeric column views only when selected; those common-path improvements
are validated by the final Commit 5/6 R1-R9 report rather than this builder comparison.

The final integrated `column` report passed all 39 adjacent-baseline checks and all 39
initial-baseline checks with no environment compatibility issues. R1 transferred exactly
103,165,600 numeric bytes per run, R2 transferred exactly 206,331,200 per run, and neither path
performed main-thread column conversion. R3 rendered exactly 1 series / 100 points and R4 exactly
24 series / 2,400 points in every measured run.
