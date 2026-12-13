# esxtop Viewer

Chart VMware ESXi performance counters from `esxtop` batch captures. Files stay in your browser.

## View a chart

1. Under **Input File(s)**, choose one or more `esxtop` CSVs. Quoted and unquoted fields both work.
2. Expand a file and select a metric or group.
3. Select **Export** to save a PNG.

To filter metrics, type at least three characters in the header. Open **Search** if the field is hidden. `cpu` matches any capitalization, while `Cpu` matches that exact case.

To collect 60 samples at five-second intervals, run `esxtop -b -d 5 -n 60` on the ESXi host and save the output as a CSV file.

## CSV settings

Open **Settings** with the gear in the upper right. **Save** stores your choices in this browser and reloads the selected files.

- **CSV parser** defaults to **WebAssembly**. Choose **TypeScript** if you encounter import problems.
- **Compression** can save memory after import. **On** attempts compression on every file and may slow loading.
- **Parallel loading** can speed up large imports. Choose **Off** to reduce peak memory.
- **Block size** sets the target amount of numeric data per worker. Larger blocks can improve compression but need more memory.

## Run locally

Run `docker compose up --build dev` and open <http://localhost:5173>. Try the sample in `tests/fixtures/esxtop_sample.csv`.

[Builds, tests and benchmarks](docs/performance.md)
