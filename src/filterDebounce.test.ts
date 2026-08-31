import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { FILTER_INPUT_DELAY_MS, scheduleFilterKeywordChange } from "./filterDebounce";

afterEach(() => {
  vi.useRealTimers();
});

describe("scheduleFilterKeywordChange", () => {
  test("notifies exactly once after an input settles", () => {
    vi.useFakeTimers();
    const onFilterKeywordChange = vi.fn<(keyword: string) => void>();

    scheduleFilterKeywordChange("cpu", onFilterKeywordChange);
    vi.advanceTimersByTime(FILTER_INPUT_DELAY_MS * 2);

    expect(onFilterKeywordChange).toHaveBeenCalledTimes(1);
    expect(onFilterKeywordChange).toHaveBeenCalledWith("cpu");
  });

  test("cancels the superseded notification while input is changing", () => {
    vi.useFakeTimers();
    const onFilterKeywordChange = vi.fn<(keyword: string) => void>();

    const cancelFirstNotification = scheduleFilterKeywordChange("c", onFilterKeywordChange);
    vi.advanceTimersByTime(FILTER_INPUT_DELAY_MS - 1);
    cancelFirstNotification();
    scheduleFilterKeywordChange("cpu", onFilterKeywordChange);
    vi.advanceTimersByTime(FILTER_INPUT_DELAY_MS);

    expect(onFilterKeywordChange).toHaveBeenCalledTimes(1);
    expect(onFilterKeywordChange).toHaveBeenCalledWith("cpu");
  });
});
