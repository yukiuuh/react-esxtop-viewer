import { describe, expect, test } from "vite-plus/test";
import { appReducer, initialState } from "./appState";

describe("appReducer", () => {
  test.each([
    {
      action: { type: "set-filter-keyword", filterKeyword: "" } as const,
      label: "filter keyword",
    },
    {
      action: { type: "set-split-position", splitPosition: 20 } as const,
      label: "split position",
    },
  ])("returns the existing state for an unchanged $label", ({ action }) => {
    expect(appReducer(initialState, action)).toBe(initialState);
  });

  test("returns a new state when the filter keyword changes", () => {
    const nextState = appReducer(initialState, {
      type: "set-filter-keyword",
      filterKeyword: "cpu",
    });

    expect(nextState).not.toBe(initialState);
    expect(nextState.filterKeyword).toBe("cpu");
  });

  test("stores selection by dataset ID and node path", () => {
    const selection = { datasetId: "dataset:first", nodePath: "Host > CPU > Usage" };
    const nextState = appReducer(initialState, {
      type: "select-node",
      selection,
      renderMeasurementToken: 1,
    });

    expect(nextState.selection).toEqual(selection);
    expect(appReducer(nextState, { type: "clear-selection" }).selection).toBeNull();
    expect(nextState.renderMeasurementToken).toBe(1);
    expect(
      appReducer(nextState, {
        type: "select-node",
        selection: { ...selection },
        renderMeasurementToken: 1,
      }),
    ).toBe(nextState);
  });
});
