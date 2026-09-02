import { describe, expect, test, vi } from "vitest";
import { bindMetricRowEvents } from "./metricRowEvents";

describe("bindMetricRowEvents", () => {
  test("forwards native tree events only while the row is mounted", () => {
    const target = new EventTarget();
    const onExpandedChange = vi.fn();
    const onSelectedChange = vi.fn();
    const unbind = bindMetricRowEvents(target, { onExpandedChange, onSelectedChange });

    target.dispatchEvent(new Event("expandedChange"));
    target.dispatchEvent(new Event("selectedChange"));
    expect(onExpandedChange).toHaveBeenCalledTimes(1);
    expect(onSelectedChange).toHaveBeenCalledTimes(1);

    unbind();
    unbind();
    target.dispatchEvent(new Event("expandedChange"));
    target.dispatchEvent(new Event("selectedChange"));
    expect(onExpandedChange).toHaveBeenCalledTimes(1);
    expect(onSelectedChange).toHaveBeenCalledTimes(1);
  });
});
