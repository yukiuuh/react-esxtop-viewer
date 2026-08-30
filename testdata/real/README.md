# Real-data verification fixture

`esxtop_sample.csv` is the checked-in reference input for full parser and
performance verification.

## Verified metadata

- File size: `91,502,707` bytes
- SHA-256: `aed77252812e19b4e46736243a3a7d9814d97be610276e0028860c6c409ea431`
- Data rows: `100`
- Parsed fields: `128,957`

These values and the structural/value hashes are stored in `expected.json`.

## Updating the fingerprint

Run the update and verification commands in the Docker development environment:

```bash
docker compose run --rm workspace yarn fixture:update
docker compose run --rm workspace yarn verify:real
```

Review every `expected.json` change together with the fixture change. Do not
update the fingerprint merely to make an unexplained verification failure pass.

## Representative-column rule

The seven checks are ordered as CPU, Memory, Network, Physical Disk, Virtual
Disk, Vcpu, and Group Cpu. CPU maps to the parser tree's `Physical Cpu`
category, and Network maps to `Network Port`; the other names map directly.

Within each category, the updater traverses the parser's real leaf fields in
ascending field-index order and selects the first field containing at least one
non-`NaN` numeric value anywhere in the complete fixture. Metric values are
canonicalized with the application's `Number.parseFloat` semantics; missing or
unparseable values become the string `NaN`. Field lists, trees, and selected
value arrays are hashed as compact JSON encoded in UTF-8.
