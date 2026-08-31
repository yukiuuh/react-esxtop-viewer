import { describe, expect, test } from "vite-plus/test";
import { appReducer, initialState } from "./appState";

const FIRST_SESSION_ID = "load-session:first";
const SECOND_SESSION_ID = "load-session:second";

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

  test("stores the active load session and preserves unchanged lifecycle state", () => {
    const loadingState = appReducer(initialState, {
      type: "start-loading",
      sessionId: FIRST_SESSION_ID,
    });
    expect(loadingState.activeLoadSessionId).toBe(FIRST_SESSION_ID);
    expect(appReducer(loadingState, { type: "start-loading", sessionId: FIRST_SESSION_ID })).toBe(
      loadingState,
    );

    const progressedState = appReducer(loadingState, {
      type: "set-loading-message",
      sessionId: FIRST_SESSION_ID,
      loadingMessage: "Parsing",
    });
    expect(progressedState.loadingMessage).toBe("Parsing");
    expect(
      appReducer(progressedState, {
        type: "set-loading-message",
        sessionId: FIRST_SESSION_ID,
        loadingMessage: "Parsing",
      }),
    ).toBe(progressedState);

    const loadedState = appReducer(loadingState, {
      type: "load-succeeded",
      sessionId: FIRST_SESSION_ID,
      datasets: loadingState.datasets,
    });
    expect(loadedState.activeLoadSessionId).toBeNull();
    expect(loadedState.loading).toBe(false);
    expect(loadedState.fileStatus).toBe("success");
    expect(
      appReducer(loadedState, {
        type: "load-succeeded",
        sessionId: FIRST_SESSION_ID,
        datasets: loadedState.datasets,
      }),
    ).toBe(loadedState);

    const failedState = appReducer(loadingState, {
      type: "load-failed",
      sessionId: FIRST_SESSION_ID,
    });
    expect(failedState.activeLoadSessionId).toBeNull();
    expect(failedState.loading).toBe(false);
    expect(failedState.fileStatus).toBe("error");
    expect(
      appReducer(failedState, {
        type: "load-failed",
        sessionId: FIRST_SESSION_ID,
      }),
    ).toBe(failedState);
    expect(appReducer(initialState, { type: "clear-files" })).toBe(initialState);
  });

  test("ignores progress, result, and error actions owned by an old session", () => {
    const firstLoadingState = appReducer(initialState, {
      type: "start-loading",
      sessionId: FIRST_SESSION_ID,
    });
    const secondLoadingState = appReducer(firstLoadingState, {
      type: "start-loading",
      sessionId: SECOND_SESSION_ID,
    });

    expect(secondLoadingState.activeLoadSessionId).toBe(SECOND_SESSION_ID);
    expect(
      appReducer(secondLoadingState, {
        type: "set-loading-message",
        sessionId: FIRST_SESSION_ID,
        loadingMessage: "Stale progress",
      }),
    ).toBe(secondLoadingState);
    expect(
      appReducer(secondLoadingState, {
        type: "load-succeeded",
        sessionId: FIRST_SESSION_ID,
        datasets: [],
      }),
    ).toBe(secondLoadingState);
    expect(
      appReducer(secondLoadingState, {
        type: "load-failed",
        sessionId: FIRST_SESSION_ID,
      }),
    ).toBe(secondLoadingState);
  });

  test("ends the active session on clear and ignores all later session actions", () => {
    const loadingState = appReducer(initialState, {
      type: "start-loading",
      sessionId: FIRST_SESSION_ID,
    });
    const clearedState = appReducer(loadingState, { type: "clear-files" });

    expect(clearedState.activeLoadSessionId).toBeNull();
    expect(clearedState.loading).toBe(false);
    expect(clearedState.fileStatus).toBe("neutral");
    expect(
      appReducer(clearedState, {
        type: "set-loading-message",
        sessionId: FIRST_SESSION_ID,
        loadingMessage: "Stale progress",
      }),
    ).toBe(clearedState);
    expect(
      appReducer(clearedState, {
        type: "load-succeeded",
        sessionId: FIRST_SESSION_ID,
        datasets: [],
      }),
    ).toBe(clearedState);
    expect(
      appReducer(clearedState, {
        type: "load-failed",
        sessionId: FIRST_SESSION_ID,
      }),
    ).toBe(clearedState);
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
