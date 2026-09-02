import { describe, expect, test, vi } from "vite-plus/test";
import {
  completeChartRenderMeasurement,
  type ChartRenderCompletionState,
  type ChartRenderMeasurement,
} from "./chartRenderCompletion";

describe("completeChartRenderMeasurement", () => {
  test("completes an exact current figure once", () => {
    const state: ChartRenderCompletionState = {};
    const onComplete = vi.fn();
    const measurement = { token: 1, onComplete } satisfies ChartRenderMeasurement;

    expect(completeChartRenderMeasurement(measurement, 1, 1, true, state)).toBe(true);
    expect(completeChartRenderMeasurement(measurement, 1, 1, true, state)).toBe(false);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  test("completes the next current token without retaining every prior token", () => {
    const state: ChartRenderCompletionState = {};
    const completed: number[] = [];
    const first = { token: 1, onComplete: () => completed.push(1) };
    const second = { token: 2, onComplete: () => completed.push(2) };

    expect(completeChartRenderMeasurement(first, 1, 1, true, state)).toBe(true);
    expect(completeChartRenderMeasurement(second, 2, 2, true, state)).toBe(true);
    expect(completeChartRenderMeasurement(second, 2, 2, true, state)).toBe(false);

    expect(completed).toEqual([1, 2]);
  });

  test("rejects interleaved stale callbacks around one current rapid selection", () => {
    const state: ChartRenderCompletionState = {};
    const completed: number[] = [];
    const first = { token: 1, onComplete: () => completed.push(1) };
    const second = { token: 2, onComplete: () => completed.push(2) };

    expect(completeChartRenderMeasurement(first, 1, 2, true, state)).toBe(false);
    expect(completeChartRenderMeasurement(second, 2, 2, true, state)).toBe(true);
    expect(completeChartRenderMeasurement(first, 1, 2, true, state)).toBe(false);
    expect(completeChartRenderMeasurement(second, 2, 2, true, state)).toBe(false);
    expect(completed).toEqual([2]);
  });

  test.each([
    {
      name: "there is no pending measurement",
      measurement: undefined,
      renderedToken: 1,
      latestToken: 1,
      figureMatches: true,
    },
    {
      name: "the rendered token belongs to an older figure",
      measurement: { token: 2, onComplete: vi.fn() },
      renderedToken: 1,
      latestToken: 2,
      figureMatches: true,
    },
    {
      name: "the captured measurement is stale",
      measurement: { token: 1, onComplete: vi.fn() },
      renderedToken: 1,
      latestToken: 2,
      figureMatches: true,
    },
    {
      name: "the rendered figure has different inputs",
      measurement: { token: 1, onComplete: vi.fn() },
      renderedToken: 1,
      latestToken: 1,
      figureMatches: false,
    },
    {
      name: "the rendered figure has no valid token",
      measurement: { token: 1, onComplete: vi.fn() },
      renderedToken: undefined,
      latestToken: 1,
      figureMatches: true,
    },
  ])("does not complete when $name", (candidate) => {
    const state: ChartRenderCompletionState = {};

    expect(
      completeChartRenderMeasurement(
        candidate.measurement,
        candidate.renderedToken,
        candidate.latestToken,
        candidate.figureMatches,
        state,
      ),
    ).toBe(false);
    expect(state.completedToken).toBeUndefined();
    if (candidate.measurement) {
      expect(candidate.measurement.onComplete).not.toHaveBeenCalled();
    }
  });
});
