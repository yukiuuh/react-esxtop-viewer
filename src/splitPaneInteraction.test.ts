import { describe, expect, test } from "vite-plus/test";
import {
  beginSplitPaneDrag,
  clampSplitPanePosition,
  createSplitPaneInteractionState,
  finishSplitPaneDrag,
  moveSplitPaneDrag,
  splitPanePositionForKey,
  splitPanePositionForPointer,
  splitPanePositionFromClientX,
} from "./splitPaneInteraction";

const bounds = { minPosition: 10, maxPosition: 90 } as const;

describe("split pane interaction", () => {
  test("clamps positions inclusively at both boundaries", () => {
    expect(clampSplitPanePosition(9, bounds)).toBe(10);
    expect(clampSplitPanePosition(10, bounds)).toBe(10);
    expect(clampSplitPanePosition(90, bounds)).toBe(90);
    expect(clampSplitPanePosition(91, bounds)).toBe(90);

    expect(splitPanePositionFromClientX(110, 100, 100, bounds)).toBe(10);
    expect(splitPanePositionFromClientX(190, 100, 100, bounds)).toBe(90);
    expect(splitPanePositionFromClientX(150, 100, 0, bounds)).toBeNull();
  });

  test("owns one pointer and commits its final position exactly once", () => {
    const initial = createSplitPaneInteractionState(20, bounds);
    const dragging = beginSplitPaneDrag(initial, 7, 120, 120);

    expect(beginSplitPaneDrag(dragging, 8, 150, 120)).toBe(dragging);
    expect(moveSplitPaneDrag(dragging, 8, 75, bounds)).toBe(dragging);

    const moved = moveSplitPaneDrag(dragging, 7, 90, bounds);
    expect(moved.position).toBe(90);

    const completed = finishSplitPaneDrag(moved, 7);
    expect(completed.committedPosition).toBe(90);
    expect(completed.state.activePointerId).toBeNull();
    expect(completed.state.pointerGrabOffsetPx).toBeNull();

    const duplicateCompletion = finishSplitPaneDrag(completed.state, 7);
    expect(duplicateCompletion.committedPosition).toBeNull();
    expect(duplicateCompletion.state).toBe(completed.state);
  });

  test("preserves the model boundary under the grabbed point", () => {
    const initial = createSplitPaneInteractionState(20, bounds);
    const dragging = beginSplitPaneDrag(initial, 7, 128.5, 120);

    expect(dragging.pointerGrabOffsetPx).toBe(8.5);
    expect(splitPanePositionForPointer(dragging, 7, 128.5, 100, 100, bounds)).toBe(20);
    expect(splitPanePositionForPointer(dragging, 7, 158.5, 100, 100, bounds)).toBe(50);
    expect(splitPanePositionForPointer(dragging, 8, 158.5, 100, 100, bounds)).toBeNull();

    const completed = finishSplitPaneDrag(dragging, 7);
    expect(
      splitPanePositionForPointer(completed.state, 7, 158.5, 100, 100, bounds),
    ).toBeNull();

    const elevenPercent = createSplitPaneInteractionState(11, bounds);
    const modelBoundaryClientX = (1280 * elevenPercent.position) / 100;
    const samePoint = modelBoundaryClientX + 8.5;
    const roundTrip = beginSplitPaneDrag(
      elevenPercent,
      9,
      samePoint,
      modelBoundaryClientX,
    );
    expect(splitPanePositionForPointer(roundTrip, 9, samePoint, 0, 1280, bounds)).toBe(11);
  });

  test("maps keyboard commands to one-percentage-point and endpoint changes", () => {
    expect(splitPanePositionForKey(20, "ArrowLeft", bounds)).toBe(19);
    expect(splitPanePositionForKey(20, "ArrowRight", bounds)).toBe(21);
    expect(splitPanePositionForKey(10, "ArrowLeft", bounds)).toBe(10);
    expect(splitPanePositionForKey(90, "ArrowRight", bounds)).toBe(90);
    expect(splitPanePositionForKey(50, "Home", bounds)).toBe(10);
    expect(splitPanePositionForKey(50, "End", bounds)).toBe(90);
    expect(splitPanePositionForKey(50, "Enter", bounds)).toBeNull();
  });
});
