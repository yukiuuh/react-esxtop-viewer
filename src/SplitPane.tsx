import React, { useCallback, useEffect, useRef, useState } from "react";
import "./SplitPane.css";
import {
  beginSplitPaneDrag,
  createSplitPaneInteractionState,
  finishSplitPaneDrag,
  moveSplitPaneDrag,
  splitPanePositionForKey,
  splitPanePositionForPointer,
  type SplitPaneBounds,
  type SplitPaneInteractionState,
} from "./splitPaneInteraction";

interface SplitPaneProps {
  initPosition?: number;
  minPosition?: number;
  maxPosition?: number;
  children: React.ReactNode;
  onPositionChanged?: (position: number) => void;
}

const ignorePositionChange = (): void => {};

const safelyReleasePointerCapture = (target: HTMLDivElement, pointerId: number): void => {
  try {
    if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
  } catch {
    // The browser may already have released capture while dispatching cancel/lost events.
  }
};

const SplitPane: React.FC<SplitPaneProps> = ({
  initPosition = 50,
  minPosition = 10,
  maxPosition = 90,
  children,
  onPositionChanged = ignorePositionChange,
}) => {
  const bounds: SplitPaneBounds = { minPosition, maxPosition };
  const [splitPos, setSplitPos] = useState<number>(
    () => createSplitPaneInteractionState(initPosition, bounds).position,
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const captureTargetRef = useRef<HTMLDivElement | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const savedUserSelectRef = useRef<string | null>(null);
  const interactionRef = useRef<SplitPaneInteractionState>(
    createSplitPaneInteractionState(initPosition, bounds),
  );

  const disableUserSelection = useCallback(() => {
    if (savedUserSelectRef.current !== null) return;
    savedUserSelectRef.current = document.body.style.userSelect;
    document.body.style.userSelect = "none";
  }, []);

  const restoreUserSelection = useCallback(() => {
    const savedUserSelect = savedUserSelectRef.current;
    if (savedUserSelect === null) return;
    document.body.style.userSelect = savedUserSelect;
    savedUserSelectRef.current = null;
  }, []);

  const cancelPendingFrame = useCallback(() => {
    const frame = animationFrameRef.current;
    if (frame === null) return;
    cancelAnimationFrame(frame);
    animationFrameRef.current = null;
  }, []);

  const scheduleLivePosition = useCallback(() => {
    if (animationFrameRef.current !== null) return;
    animationFrameRef.current = requestAnimationFrame(() => {
      animationFrameRef.current = null;
      setSplitPos(interactionRef.current.position);
    });
  }, []);

  const updatePointerPosition = useCallback(
    (pointerId: number, clientX: number): boolean => {
      const containerRect = containerRef.current?.getBoundingClientRect();
      if (!containerRect) return false;
      const currentInteraction = interactionRef.current;
      const position = splitPanePositionForPointer(
        currentInteraction,
        pointerId,
        clientX,
        containerRect.left,
        containerRect.width,
        { minPosition, maxPosition },
      );
      if (position === null) return false;
      const nextInteraction = moveSplitPaneDrag(
        currentInteraction,
        pointerId,
        position,
        { minPosition, maxPosition },
      );
      if (nextInteraction === currentInteraction) return false;
      interactionRef.current = nextInteraction;
      return true;
    },
    [maxPosition, minPosition],
  );

  const finishDrag = useCallback(
    (pointerId: number, releaseCapture: boolean) => {
      const completion = finishSplitPaneDrag(interactionRef.current, pointerId);
      if (completion.committedPosition === null) return;

      interactionRef.current = completion.state;
      cancelPendingFrame();
      setSplitPos(completion.committedPosition);
      restoreUserSelection();

      const captureTarget = captureTargetRef.current;
      captureTargetRef.current = null;
      if (releaseCapture && captureTarget) safelyReleasePointerCapture(captureTarget, pointerId);
      onPositionChanged(completion.committedPosition);
    },
    [cancelPendingFrame, onPositionChanged, restoreUserSelection],
  );

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!event.isPrimary || event.button !== 0) return;
      const currentInteraction = interactionRef.current;
      const containerRect = containerRef.current?.getBoundingClientRect();
      if (!containerRect || containerRect.width <= 0) return;
      const modelBoundaryClientX =
        containerRect.left + (containerRect.width * currentInteraction.position) / 100;
      const nextInteraction = beginSplitPaneDrag(
        currentInteraction,
        event.pointerId,
        event.clientX,
        modelBoundaryClientX,
      );
      if (nextInteraction === currentInteraction) return;

      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        return;
      }

      event.preventDefault();
      event.currentTarget.focus();
      interactionRef.current = nextInteraction;
      captureTargetRef.current = event.currentTarget;
      disableUserSelection();
    },
    [disableUserSelection],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!updatePointerPosition(event.pointerId, event.clientX)) return;
      scheduleLivePosition();
    },
    [scheduleLivePosition, updatePointerPosition],
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      updatePointerPosition(event.pointerId, event.clientX);
      finishDrag(event.pointerId, true);
    },
    [finishDrag, updatePointerPosition],
  );

  const handlePointerCancel = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      finishDrag(event.pointerId, true);
    },
    [finishDrag],
  );

  const handleLostPointerCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      finishDrag(event.pointerId, false);
    },
    [finishDrag],
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (interactionRef.current.activePointerId !== null) return;
      const nextPosition = splitPanePositionForKey(interactionRef.current.position, event.key, {
        minPosition,
        maxPosition,
      });
      if (nextPosition === null) return;
      event.preventDefault();
      if (nextPosition === interactionRef.current.position) return;

      interactionRef.current = { ...interactionRef.current, position: nextPosition };
      cancelPendingFrame();
      setSplitPos(nextPosition);
      onPositionChanged(nextPosition);
    },
    [cancelPendingFrame, maxPosition, minPosition, onPositionChanged],
  );

  useEffect(() => {
    return () => {
      cancelPendingFrame();
      const pointerId = interactionRef.current.activePointerId;
      interactionRef.current = {
        ...interactionRef.current,
        activePointerId: null,
        pointerGrabOffsetPx: null,
      };
      const captureTarget = captureTargetRef.current;
      captureTargetRef.current = null;
      if (pointerId !== null && captureTarget) safelyReleasePointerCapture(captureTarget, pointerId);
      restoreUserSelection();
    };
  }, [cancelPendingFrame, restoreUserSelection]);

  const childElements = React.Children.toArray(children);

  return (
    <div
      ref={containerRef}
      className="split-pane"
      data-testid="split-pane"
    >
      <div
        className="split-pane__primary"
        data-testid="split-pane-primary"
        style={{ flexBasis: `${splitPos}%` }}
      >
        {childElements[0]}
      </div>
      <div
        aria-label="Resize metric browser and chart"
        aria-orientation="vertical"
        aria-valuemax={maxPosition}
        aria-valuemin={minPosition}
        aria-valuenow={splitPos}
        className="split-pane__separator"
        data-testid="split-pane-separator"
        onKeyDown={handleKeyDown}
        onLostPointerCapture={handleLostPointerCapture}
        onPointerCancel={handlePointerCancel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        role="separator"
        tabIndex={0}
      />
      <div className="split-pane__secondary" data-testid="split-pane-secondary">
        {childElements[1]}
      </div>
    </div>
  );
};
export default SplitPane;
