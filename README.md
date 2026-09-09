# esxtop Viewer

Visualize esxtop data captured in batch mode.

## Requirements

- Docker Engine
- Docker Compose

Node.js, Yarn, Playwright, and Chromium run inside the development image. No host
Node.js installation is required. Native Tauri packages continue to be built on
their target operating systems.

## Development

Build the pinned Node 24.4.1 development image and start Vite:

```sh
docker compose up --build dev
```

Open <http://localhost:5173>. The repository, including `testdata/real`, is bind
mounted at `/workspace`. Dependencies and the Yarn cache use Docker volumes.

After `package.json` or `yarn.lock` changes, rebuild before starting another
container:

```sh
docker compose build workspace dev
```

The same Compose `workspace` service backs the Dev Container configuration.

## Checks

Run all project commands in the development image:

```sh
docker compose run --rm workspace yarn run check
docker compose run --rm workspace yarn verify:real
```

Run an individual gate when iterating:

```sh
docker compose run --rm workspace yarn typecheck
docker compose run --rm workspace yarn lint
docker compose run --rm workspace yarn test:unit
```

## Performance measurements

The formal reference profile defaults to CPUs `0-7`, 12 GiB memory, and 2 GiB
shared memory. Run it on the designated reference Docker host:

```sh
docker compose -f compose.yaml -f compose.perf.yaml run --rm \
  -e PERF_REVISION=commit-sha-or-label \
  workspace yarn perf:real \
  --budget-profile standard \
  --output .perf/after.json

docker compose -f compose.yaml -f compose.perf.yaml run --rm workspace \
  yarn perf:compare \
  --base perf/baselines/previous.json \
  --current .perf/after.json
```

Use `standard` unless the implementation commit has a dedicated profile:
Commit 4 uses `cancellation`, Commit 5 `queue`, Commit 6 `column`, Commit 7
`tree`, and Commit 8 `plotly`. The comparison command defaults to the profile recorded by the run;
`--profile PROFILE` is available for an explicit override. See
`docs/performance.md` for the full mapping.

The runner validates the OS, CPU model, logical CPU count, cgroup memory limit,
Node.js version, Chromium version, and browser launch options against
`perf/environment.json`. It also verifies a per-build browser identity and
records the served production artifact SHA-256. Changing only `PERF_CPUSET` or
`PERF_MEMORY_LIMIT` is therefore rejected. Shared memory is fixed at 2 GiB in
`compose.perf.yaml`; changing the Compose profile invalidates formal
comparability and must not be used to update a formal baseline.

GitHub Actions runs the same R1-R9 scenarios as monitoring data with CPUs `0-1`,
6 GiB memory, and 2 GiB shared memory. The workflow records matching transient
environment metadata before the run. These hosted-runner results are uploaded
for trend tracking and must not replace the formal 8-CPU/12-GiB baseline.

The current parser counts row dimensions once, transfers numeric columns and a
compact flat field-tree schema from the parser Worker, and keeps one Plotly
instance mounted while metrics change. Legend and zoom state are preserved when
the series-name order stays the same and reset when it changes. R3/R4 also
record `chart.metricSwitch.durationMs` for a second metric selection.

## Web build

Build the static web application in the workspace container:

```sh
docker compose run --rm workspace yarn build
```

Record the canonical production bundle size and build duration, writing paired
JSON and Markdown reports to `.perf/build-budget.*`:

```sh
docker compose run --rm workspace yarn build:budget \
  --revision commit-sha-or-label
```

The canonical build uses an empty `BASE_PATH` and disables performance
instrumentation. The report compares the uncompressed total under
`dist/assets/**` with the C9 reference (5,999,731 bytes) for visibility; bundle
size is not a pass/fail threshold. Build failures and missing/invalid artifacts
still fail. This check is separate from the GitHub Pages build, which uses the
repository subpath as `BASE_PATH` on deployment.

Build the deployable nginx image with the `runtime` target:

```sh
docker build --target runtime -t react-esxtop-viewer .
docker run --rm -p 8080:80 react-esxtop-viewer
```

For a hosted subpath, pass the same base path used by the deployment:

```sh
docker build \
  --target runtime \
  --build-arg BASE_PATH=react-esxtop-viewer \
  -t react-esxtop-viewer .
```

## Toolchain

The Docker toolchain pins Node.js 24.4.1, Yarn 1.22.22, Playwright 1.62.1, and
Chrome for Testing 151.0.7922.34 (Playwright Chromium revision 1234). The project
uses Vite+ through the local `vp` CLI exposed by Yarn scripts.
