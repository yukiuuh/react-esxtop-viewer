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
    {
      action: { type: "set-loading-message", loadingMessage: "" } as const,
      label: "loading message",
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

  test("returns the existing state for unchanged load lifecycle results", () => {
    const loadingState = appReducer(initialState, { type: "start-loading" });
    expect(appReducer(loadingState, { type: "start-loading" })).toBe(loadingState);

    const loadedState = appReducer(loadingState, {
      type: "load-succeeded",
      datasets: loadingState.datasets,
    });
    expect(
      appReducer(loadedState, { type: "load-succeeded", datasets: loadedState.datasets }),
    ).toBe(loadedState);

    const failedState = appReducer(loadingState, { type: "load-failed" });
    expect(appReducer(failedState, { type: "load-failed" })).toBe(failedState);
    expect(appReducer(initialState, { type: "clear-files" })).toBe(initialState);
  });

  test("stores selection by dataset ID and node path", () => {
    const selection = { datasetId: "dataset:first", nodePath: "Host > CPU > Usage" };
    const nextState = appReducer(initialState, {
      type: "select-node",
      selection,
      renderMeasurementToken: 1,
    });

    expect(nextState.selection).toEqual(selection);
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
