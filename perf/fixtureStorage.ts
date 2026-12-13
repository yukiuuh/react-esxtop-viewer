import fixture from "../tests/fixtures/esxtop_sample.expected.json" with { type: "json" };

// The fixture's numeric width includes the trailing empty cell and excludes
// the timestamp. Its zero count comes from the independent parseFloat scan.
export const DENSE_FIXTURE_BYTES =
  fixture.rowCount * fixture.fieldCount * Float64Array.BYTES_PER_ELEMENT;
export const PACKED_FIXTURE_BYTES =
  fixture.rowCount *
    (fixture.fieldCount - fixture.zeroColumnCount) *
    Float64Array.BYTES_PER_ELEMENT +
  fixture.fieldCount * Uint32Array.BYTES_PER_ELEMENT;
