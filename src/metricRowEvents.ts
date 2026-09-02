export interface MetricRowEventTarget {
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

export interface MetricRowEventHandlers {
  readonly onExpandedChange: EventListener;
  readonly onSelectedChange: EventListener;
}

export const bindMetricRowEvents = (
  target: MetricRowEventTarget,
  handlers: MetricRowEventHandlers,
): (() => void) => {
  target.addEventListener("expandedChange", handlers.onExpandedChange);
  target.addEventListener("selectedChange", handlers.onSelectedChange);

  let bound = true;
  return () => {
    if (!bound) return;
    bound = false;
    target.removeEventListener("expandedChange", handlers.onExpandedChange);
    target.removeEventListener("selectedChange", handlers.onSelectedChange);
  };
};
