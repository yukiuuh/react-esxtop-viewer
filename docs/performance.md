# Development and verification

Run these commands from the repository root. Docker tests and compiles the Rust CSV parser. Rebuild the workspace image after changing `wasm-csv/`, `package.json` or `yarn.lock`.

```sh
docker compose build workspace
docker compose run --rm workspace yarn run check
```

`check` runs type checks, lint, unit tests, Chromium tests and a production build with a size report. For browser tests alone, run `docker compose run --rm workspace yarn verify:real`.

## Test data

[tests/fixtures](../tests/fixtures) contains the anonymized `esxtop_sample.csv` and three small parser cases for unquoted fields, mixed metrics and joined fields. The browser tests check the sample's dimensions, field list, tree and seven representative columns against its [fingerprint](../tests/fixtures/esxtop_sample.expected.json).

The [reference scan](../scripts/lib/real-data-fingerprint.ts) uses `Number.parseFloat`. Only columns containing positive zero in every row count toward `zeroColumnCount`. The sample's trailing comma adds a column of `NaN` values.

Investigate mismatches before updating the fingerprint. When replacing the sample, anonymize it first, run `docker compose run --rm workspace yarn fixture:update` and review both files together. Rerun `check`.

## Web builds

Web builds, including GitHub Pages, embed the WebAssembly module in the CSV worker. Run `docker compose run --rm workspace yarn build` for static files in `dist/`. Add `-e BASE_PATH=/my-app/` before `workspace` for a site under `/my-app/`.

To serve the default build with nginx, run the runtime image.

```sh
docker build --target runtime -t react-esxtop-viewer .
docker run --rm -p 8080:80 react-esxtop-viewer
```

### CSV parser

Outside Docker, install rustup. Vite runs Cargo with the [pinned toolchain](../wasm-csv/rust-toolchain.toml). For a TypeScript-only build, run `ESXTOP_CSV_PARSER=js yarn build`. This skips Cargo and hides the parser setting.

Under **Settings → CSV parser**, choose **TypeScript** to bypass WebAssembly. Filter the browser console for `[esxtop:csv]`. The final `Parsed` message reports `parser=wasm` for WebAssembly and `parser=js` for TypeScript. If WebAssembly initialization fails, the worker logs the cause and continues in TypeScript (`parser=bytes`).

## Desktop builds

Keep `package.json` and the application package in `src-tauri/Cargo.toml` and `Cargo.lock` in sync. Run `python3 scripts/check-version.py` with Python 3.11 or later. Tauri reads the display version from `package.json`.

Use **Desktop builds → Run workflow** to test one OS. Linux runs the built application through Tauri WebDriver. Windows starts the release executable and attaches EdgeDriver to its WebView2 instance. Both platforms test CSV import, chart rendering and time slicing. Linux also verifies CSV, PNG and ZIP files saved through native dialogs. macOS builds both architectures without WebDriver.

## Continuous integration

- Pull requests into `main` run web checks, desktop builds and a paired R1–R8 benchmark. Documentation-only PRs skip these jobs. Docker and nginx changes also test the production image.
- [Dependabot checks](../scripts/ci_plan.py) follow the affected packages. For example, Playwright runs web checks and smoke, while Tauri crates run desktop builds. Unclassified changes keep the full suite. All PRs check locked dependencies and versions.
- Pushes to `main` run web and security checks without deploying. Weekly runs check dependencies and versions and run R1–R8 once after warm-up.
- A `v<version>` tag on a commit in `main` creates a draft release with desktop installers and `pages-<commit>.tar.gz` after web, desktop, runtime image, security and smoke checks pass.
- Publish the draft as a stable release to deploy the attached Pages build. The `github-pages` environment must allow `v*` tags. If deployment fails, rerun the Pages workflow for that release.

For branch protection, require the GitHub Actions check **PR checks** and enable **Require branches to be up to date before merging** on `main`. The check compares the plan with each job’s result. Only planned skips are accepted. After a base change, update the PR branch to trigger a fresh run. Rerunning the original workflow uses its original revisions.

PR benchmarks run the base and proposed merge sequentially on one runner using the candidate’s Playwright browser. Reports must match on Chromium and Node versions. Only reference runs require the versions in `perf/environment.json`. To compare manually, select **CI → Run workflow → compare**, choose the candidate ref and enter the base revision.

- R1 (one file) and R2 (two files) alternate TypeScript and WASM in the same build. Warm-ups compare decoded values, timestamps, headers, fields and trees. R1 also blocks WASM compilation with parallel loading off to verify the TypeScript fallback. Each timed import checks which parser ran.
- R3–R8 use the default parser. The summary shows medians and advisory changes. A dash means no comparable value. Numeric parse time sums conversion work across streams. Peak memory covers the container.
- A failed measurement leaves other results available. Base failures produce a warning. Candidate failures fail the job.

## CSV import benchmarks

Run the sample or the [generated matrix](../perf/csvMatrix.ts) in Chromium. To measure TypeScript alone, add `-e ESXTOP_CSV_PARSER=js` before `workspace`.

```sh
docker compose run --rm workspace yarn tsx perf/compareCsv.ts
docker compose run --rm workspace yarn tsx perf/compareCsv.ts matrix
```

| Input | Coverage |
| --- | --- |
| `sample` (default) | TypeScript and WASM with Auto compression, plus WASM with Off and On |
| `pair` | Two copies of the sample with a shared schema |
| `small`, `medium`, `large` | Off and Auto on 4, 160 and 272 sample rows, truncated or repeated |
| `unique` | 272 generated rows with no repeated values within a column |
| `dense`, `late`, `burst` | Replace quoted zeros throughout the sample, in its second half or in one late row |
| `matrix` | TypeScript and WASM with Auto, plus WASM with Off, across ten generated inputs |

Use `all` to run the entire table or select one case such as `wide-mixed`. The runner generates one temporary CSV at a time. Each matrix case holds 256 MiB of uncompressed numbers.

- Shapes (rows × columns) are `wide` (256 × 131,072), `tall` (65,536 × 512) and `both` (1,024 × 32,768).
- Each shape has `repeated`, `mixed` and `changing` variants. Repeated columns use constants, cycles and runs. Half the columns in `mixed` and all columns in `changing` have a unique value in every row.
- `wide-variable` mixes signed decimals and integers of different lengths.

Parallel loading and block size stay on Auto. The [worker](../src/parsers/esxtopParser.worker.ts) can grow blocks to a 32 MiB target when compression looks useful. Larger blocks share index costs across more rows but increase temporary memory per worker.

One warm-up per variant checks fields, tree, timestamps and decoded values. Matrix cases also check generated reference values. Timed runs verify the parser and transfer size. The default is five runs per variant (`CSV_RUNS`).

Read `.perf/csv-<input>.md` for medians and variability. The matching JSON contains the environment, hashes, timings and raw samples.

- **Load ms** measures the full import through dataset registration. **Body ms** can overlap header and tree work. **Read ms**, **Parse ms** and **Output ms** sum work across body streams.
- **Peak MiB** samples Chromium renderer memory (Linux `RssAnon`, including workers) every 25 ms during import. Short peaks can be missed.
- **Numeric MiB** counts transferred values and indexes. **Saved %** compares those bytes with uncompressed Float64 values. Reading columns after import can allocate additional memory.

To compare two instrumented WASM revisions, copy the first run's `.perf/parser-wasm` to `.perf/before`. Rebuild the next revision and repeat the same input with `-e CSV_BASELINE_DIR=.perf/before` before `workspace`. The matrix compares both revisions with Auto and Off.

## Reference benchmarks

Use the [reference environment](../perf/environment.json) for formal R1–R8 baselines. These scenarios cover loading, chart rendering, filtering, cancellation and cleanup. Record both revisions with the current harness. The checked-in reports use the previous nine-scenario format.

```sh
docker compose -f compose.yaml -f compose.perf.yaml run --rm \
  -e PERF_REVISION="$(git rev-parse HEAD)" workspace yarn perf:real --output .perf/before.json
# Switch to the candidate revision and rebuild the workspace image if needed.
docker compose -f compose.yaml -f compose.perf.yaml run --rm \
  -e PERF_REVISION="$(git rev-parse HEAD)" workspace yarn perf:real --output .perf/after.json
docker compose run --rm workspace yarn perf:compare \
  --base .perf/before.json --current .perf/after.json
```

Keep local reports in `.perf/` and CI results in workflow artifacts.
