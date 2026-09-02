export interface SplitPaneBounds {
  readonly minPosition: number;
  readonly maxPosition: number;
}

export interface SplitPaneInteractionState {
  readonly position: number;
  readonly activePointerId: number | null;
  readonly pointerGrabOffsetPx: number | null;
}

export interface SplitPaneDragCompletion {
  readonly state: SplitPaneInteractionState;
  readonly committedPosition: number | null;
}

export const clampSplitPanePosition = (
  position: number,
  { minPosition, maxPosition }: SplitPaneBounds,
): number => Math.min(maxPosition, Math.max(minPosition, position));

export const createSplitPaneInteractionState = (
  initialPosition: number,
  bounds: SplitPaneBounds,
): SplitPaneInteractionState => ({
  position: clampSplitPanePosition(initialPosition, bounds),
  activePointerId: null,
  pointerGrabOffsetPx: null,
});

export const beginSplitPaneDrag = (
  state: SplitPaneInteractionState,
  pointerId: number,
  pointerClientX: number,
  modelBoundaryClientX: number,
): SplitPaneInteractionState => {
  if (
    state.activePointerId !== null ||
    !Number.isFinite(pointerClientX) ||
    !Number.isFinite(modelBoundaryClientX)
  ) {
    return state;
  }
  return {
    ...state,
    activePointerId: pointerId,
    pointerGrabOffsetPx: pointerClientX - modelBoundaryClientX,
  };
};

export const moveSplitPaneDrag = (
  state: SplitPaneInteractionState,
  pointerId: number,
  position: number,
  bounds: SplitPaneBounds,
): SplitPaneInteractionState => {
  if (state.activePointerId !== pointerId) return state;
  const nextPosition = clampSplitPanePosition(position, bounds);
  if (nextPosition === state.position) return state;
  return { ...state, position: nextPosition };
};

export const finishSplitPaneDrag = (
  state: SplitPaneInteractionState,
  pointerId: number,
): SplitPaneDragCompletion => {
  if (state.activePointerId !== pointerId) {
    return { state, committedPosition: null };
  }
  return {
    state: { ...state, activePointerId: null, pointerGrabOffsetPx: null },
    committedPosition: state.position,
  };
};

export const splitPanePositionFromClientX = (
  clientX: number,
  containerLeft: number,
  containerWidth: number,
  bounds: SplitPaneBounds,
): number | null => {
  if (!Number.isFinite(clientX) || !Number.isFinite(containerLeft) || containerWidth <= 0) {
    return null;
  }
  const position = ((clientX - containerLeft) / containerWidth) * 100;
  return clampSplitPanePosition(position, bounds);
};

export const splitPanePositionForPointer = (
  state: SplitPaneInteractionState,
  pointerId: number,
  clientX: number,
  containerLeft: number,
  containerWidth: number,
  bounds: SplitPaneBounds,
): number | null => {
  if (state.activePointerId !== pointerId || state.pointerGrabOffsetPx === null) return null;
  const modeledPointerClientX =
    containerLeft + (containerWidth * state.position) / 100 + state.pointerGrabOffsetPx;
  const unchangedTolerance =
    Number.EPSILON * Math.max(1, Math.abs(clientX), Math.abs(modeledPointerClientX)) * 8;
  if (Math.abs(clientX - modeledPointerClientX) <= unchangedTolerance) return state.position;
  return splitPanePositionFromClientX(
    clientX - state.pointerGrabOffsetPx,
    containerLeft,
    containerWidth,
    bounds,
  );
};

export const splitPanePositionForKey = (
  currentPosition: number,
  key: string,
  bounds: SplitPaneBounds,
): number | null => {
  switch (key) {
    case "ArrowLeft":
      return clampSplitPanePosition(currentPosition - 1, bounds);
    case "ArrowRight":
      return clampSplitPanePosition(currentPosition + 1, bounds);
    case "Home":
      return bounds.minPosition;
    case "End":
      return bounds.maxPosition;
    default:
      return null;
  }
};
