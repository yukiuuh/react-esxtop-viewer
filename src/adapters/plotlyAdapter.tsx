import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import type { CSSProperties } from "react";
import Plotly from "plotly.js-dist-min";
import type { Config, Data, Layout, PlotData, PlotRelayoutEvent } from "plotly.js";
import createPlotlyComponentModule from "react-plotly.js/factory.js";
import type { Figure } from "react-plotly.js";
import type { ChartLayout, ChartRelayoutPatch } from "../chartLayout";
import type { ChartSeries } from "../chartSeries";
import type { MetricColumn } from "../models/dataset";
import { perfCollector } from "../perf/collector";

const createPlotlyComponent =
  (
    createPlotlyComponentModule as {
      default?: typeof createPlotlyComponentModule;
    }
  ).default ?? createPlotlyComponentModule;
const Plot = createPlotlyComponent(Plotly);

export const MARKER_POINT_LIMIT = 1_000;
export const PLOTLY_CHART_CLASS_NAME = "plotly-chart";

const plotHostStyle = {
  position: "relative",
  width: "100%",
  height: "100%",
  minWidth: 0,
  minHeight: 0,
  overflow: "hidden",
} satisfies CSSProperties;
const plotStyle = {
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
} satisfies CSSProperties;
const createPlotConfig = (onExportPng: () => Promise<void>) =>
  ({
    responsive: false,
    doubleClick: "autosize",
    displayModeBar: true,
    modeBarButtonsToRemove: ["toImage", "select2d", "lasso2d"],
    modeBarButtonsToAdd: [
      {
        name: "exportPng",
        title: "Export PNG",
        icon: Plotly.Icons.camera,
        click: () => {
          // The chart reports errors and rethrows for programmatic callers.
          void onExportPng().catch(() => {});
        },
      },
    ],
  }) satisfies Partial<Config>;

export type LegendSetting = {
  readonly name: string;
  readonly visible: boolean;
};

type PlotlyRelayoutInput = {
  readonly "xaxis.range"?: readonly (string | number | Date | null)[] | undefined;
  readonly "xaxis.autorange"?: boolean;
  readonly "yaxis.autorange"?: boolean;
  readonly "xaxis.range[0]"?: string | number;
  readonly "xaxis.range[1]"?: string | number;
  readonly "yaxis.range[0]"?: string | number;
  readonly "yaxis.range[1]"?: string | number;
};

export type ScatterGlSeries = {
  readonly type: "scattergl";
  readonly x: PlotData["x"];
  readonly y: PlotData["y"];
  readonly name?: string;
  readonly marker: {
    readonly symbol: "circle";
    readonly opacity: number;
    readonly size: number;
  };
  readonly mode: "lines+markers" | "lines";
  readonly visible: true | "legendonly";
};

type ScatterGlBaseSeries = Omit<ScatterGlSeries, "visible">;

type LegendSeries = {
  readonly name?: string;
  readonly visible?: boolean | "legendonly";
};

export const buildLegendSettings = (series: readonly LegendSeries[]): LegendSetting[] =>
  series.map((item) => ({
    name: item.name || "",
    visible: item.visible === undefined || item.visible === true,
  }));

export const hasSameLegendSeries = (
  previousSettings: readonly LegendSetting[],
  nextSettings: readonly LegendSetting[],
): boolean =>
  previousSettings.length === nextSettings.length &&
  previousSettings.every((setting, index) => setting.name === nextSettings[index]?.name);

export const hasSameLegendSettings = (
  previousSettings: readonly LegendSetting[],
  nextSettings: readonly LegendSetting[],
): boolean =>
  previousSettings.length === nextSettings.length &&
  previousSettings.every(
    (setting, index) =>
      setting.name === nextSettings[index]?.name && setting.visible === nextSettings[index]?.visible,
  );

export const reconcileLegendSettings = (
  previousSettings: LegendSetting[],
  nextDefaultSettings: LegendSetting[],
): LegendSetting[] =>
  hasSameLegendSeries(previousSettings, nextDefaultSettings)
    ? previousSettings
    : nextDefaultSettings;

const compactPlotlyColumn = (
  column: MetricColumn,
  cache: WeakMap<MetricColumn, PlotData["x"]>,
): PlotData["x"] => {
  const cached = cache.get(column);
  if (cached !== undefined) return cached;

  const compact = column instanceof Float64Array ? new Float64Array(column) : Array.from(column);
  cache.set(column, compact);
  return compact;
};

export const buildPlotlyBaseSeries = (
  series: readonly ChartSeries[],
  columns: WeakMap<MetricColumn, PlotData["x"]> = new WeakMap(),
): ScatterGlBaseSeries[] => {
  const totalPointCount = series.reduce((total, item) => total + item.y.length, 0);
  const mode = totalPointCount <= MARKER_POINT_LIMIT ? "lines+markers" : "lines";

  return series.map((item) =>
    ({
      type: "scattergl",
      x: compactPlotlyColumn(item.x, columns),
      y: compactPlotlyColumn(item.y, columns),
      ...(item.name === undefined ? {} : { name: item.name }),
      marker: { symbol: "circle", opacity: 1, size: item.markerSize },
      mode,
    }) satisfies ScatterGlBaseSeries,
  );
};

export const applyLegendVisibility = (
  series: readonly ScatterGlBaseSeries[],
  legendSettings: readonly LegendSetting[],
): ScatterGlSeries[] =>
  series.map((item) => {
    const visible = legendSettings.find((setting) => setting.name === item.name)?.visible;
    return {
      ...item,
      visible: visible === undefined || visible ? true : "legendonly",
    };
  });

export const normalizeRelayoutEvent = (
  event: Readonly<PlotlyRelayoutInput>,
): ChartRelayoutPatch => {
  const patch: ChartRelayoutPatch = {};

  const xAutorange = event["xaxis.autorange"];
  if (xAutorange !== undefined) patch.xAutorange = xAutorange;
  const yAutorange = event["yaxis.autorange"];
  if (yAutorange !== undefined) patch.yAutorange = yAutorange;
  const xRangeStart = event["xaxis.range[0]"] ?? event["xaxis.range"]?.[0];
  if (typeof xRangeStart === "number" || typeof xRangeStart === "string")
    patch.xRangeStart = xRangeStart;
  const xRangeEnd = event["xaxis.range[1]"] ?? event["xaxis.range"]?.[1];
  if (typeof xRangeEnd === "number" || typeof xRangeEnd === "string") patch.xRangeEnd = xRangeEnd;
  const yRangeStart = event["yaxis.range[0]"];
  if (yRangeStart !== undefined) patch.yRangeStart = yRangeStart;
  const yRangeEnd = event["yaxis.range[1]"];
  if (yRangeEnd !== undefined) patch.yRangeEnd = yRangeEnd;

  return patch;
};

const hasRelayoutChanges = (patch: ChartRelayoutPatch): boolean =>
  patch.xAutorange !== undefined ||
  patch.yAutorange !== undefined ||
  patch.xRangeStart !== undefined ||
  patch.xRangeEnd !== undefined ||
  patch.yRangeStart !== undefined ||
  patch.yRangeEnd !== undefined;

interface ResizeObserverPort {
  observe(target: Element): void;
  disconnect(): void;
}

export interface PlotlyResizeRuntime {
  createObserver(callback: () => void): ResizeObserverPort;
  requestFrame(callback: FrameRequestCallback): number;
  cancelFrame(handle: number): void;
}

const browserResizeRuntime = (): PlotlyResizeRuntime => ({
  createObserver: (callback) => new ResizeObserver(callback),
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
});

export const observePlotlyResize = (
  target: Element,
  resize: () => void,
  runtime: PlotlyResizeRuntime = browserResizeRuntime(),
): (() => void) => {
  let active = true;
  let pendingFrame: number | null = null;
  const initialRect = target.getBoundingClientRect();
  let previousWidth = Math.round(initialRect.width);
  let previousHeight = Math.round(initialRect.height);
  const observer = runtime.createObserver(() => {
    if (!active) return;
    const nextRect = target.getBoundingClientRect();
    const nextWidth = Math.round(nextRect.width);
    const nextHeight = Math.round(nextRect.height);
    if (nextWidth === previousWidth && nextHeight === previousHeight) return;
    previousWidth = nextWidth;
    previousHeight = nextHeight;
    if (pendingFrame !== null) return;
    pendingFrame = runtime.requestFrame(() => {
      pendingFrame = null;
      if (active) resize();
    });
  });
  observer.observe(target);

  return () => {
    if (!active) return;
    active = false;
    observer.disconnect();
    if (pendingFrame !== null) {
      runtime.cancelFrame(pendingFrame);
      pendingFrame = null;
    }
  };
};

export interface PlotlyChartRenderEvent {
  readonly renderedToken: number | undefined;
  readonly matchesLatestInputs: boolean;
}

export interface PlotlyChartHandle {
  exportPng(): Promise<string>;
}

interface PlotlyChartProps {
  readonly onExportPng: () => Promise<void>;
  readonly series: readonly ChartSeries[];
  readonly legendSettings: readonly LegendSetting[];
  readonly layout: ChartLayout;
  readonly revision?: number;
  readonly onAfterPlot: (event: PlotlyChartRenderEvent) => void;
  readonly onLegendSettingsChanged: (settings: LegendSetting[]) => void;
  readonly onRelayout: (patch: ChartRelayoutPatch) => void;
  readonly onError: (error: Error) => void;
}

interface PlotlyGraphElement extends HTMLElement {
  readonly data?: Data[];
  readonly layout?: Partial<Layout>;
}

export interface PlotlyRenderIdentity {
  readonly data: readonly Data[];
  readonly layout: Readonly<Partial<Layout>>;
}

interface LatestPlotlyRender extends PlotlyRenderIdentity {
  readonly data: Data[];
  readonly layout: Partial<Layout>;
  readonly onAfterPlot: PlotlyChartProps["onAfterPlot"];
  readonly onLegendSettingsChanged: PlotlyChartProps["onLegendSettingsChanged"];
  readonly onRelayout: PlotlyChartProps["onRelayout"];
  readonly onError: PlotlyChartProps["onError"];
}

export interface PendingPlotlyRender extends PlotlyRenderIdentity {
  afterPlotConsumed: boolean;
}

export interface ConsumedPlotlyAfterPlot<Render extends PendingPlotlyRender> {
  readonly expected: Render;
  readonly matchesLatestInputs: boolean;
}

const renderToken = (layout: Readonly<Partial<Layout>>): number | undefined => {
  const value = layout.datarevision;
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
};

export const isExpectedLatestPlotlyRender = (
  rendered: PlotlyRenderIdentity,
  expected: PlotlyRenderIdentity,
  latest: PlotlyRenderIdentity,
): boolean =>
  expected.data === latest.data &&
  expected.layout === latest.layout &&
  renderToken(rendered.layout) === renderToken(expected.layout);

export const consumeNextPlotlyAfterPlot = <Render extends PendingPlotlyRender>(
  queue: Render[],
  rendered: PlotlyRenderIdentity,
  latest: PlotlyRenderIdentity,
): ConsumedPlotlyAfterPlot<Render> | undefined => {
  const renderedToken = renderToken(rendered.layout);
  const expectedIndex = queue.findIndex(
    (candidate) => renderToken(candidate.layout) === renderedToken,
  );
  if (expectedIndex < 0) return undefined;

  const consumed = queue.splice(0, expectedIndex + 1);
  for (const candidate of consumed) candidate.afterPlotConsumed = true;
  const expected = consumed[consumed.length - 1];
  if (expected === undefined) return undefined;
  return {
    expected,
    matchesLatestInputs: isExpectedLatestPlotlyRender(rendered, expected, latest),
  };
};

export const consumePlotlyUpdateFallback = <Render extends PendingPlotlyRender>(
  queue: Render[],
  expected: Render,
  rendered: PlotlyRenderIdentity,
  latest: PlotlyRenderIdentity,
): boolean | undefined => {
  if (expected.afterPlotConsumed || queue[0] !== expected) return undefined;
  queue.shift();
  return isExpectedLatestPlotlyRender(rendered, expected, latest);
};

const PlotlyChart = memo(
  forwardRef<PlotlyChartHandle, PlotlyChartProps>((props, ref) => {
    const plotConfig = useMemo(() => createPlotConfig(props.onExportPng), [props.onExportPng]);
    const columnCacheRef = useRef(new WeakMap<MetricColumn, PlotData["x"]>());
    const compactSeries = useMemo(
      () => buildPlotlyBaseSeries(props.series, columnCacheRef.current),
      [props.series],
    );
    const data = useMemo<Data[]>(
      () => applyLegendVisibility(compactSeries, props.legendSettings),
      [compactSeries, props.legendSettings],
    );
    const layout = useMemo<Partial<Layout>>(
      () => ({
        ...props.layout,
        ...(props.revision === undefined ? {} : { datarevision: props.revision }),
      }),
      [props.layout, props.revision],
    );

    const pendingRender = useMemo<LatestPlotlyRender & PendingPlotlyRender>(
      () => ({
        data,
        layout,
        onAfterPlot: props.onAfterPlot,
        onLegendSettingsChanged: props.onLegendSettingsChanged,
        onRelayout: props.onRelayout,
        onError: props.onError,
        afterPlotConsumed: false,
      }),
      [
        data,
        layout,
        props.onAfterPlot,
        props.onError,
        props.onLegendSettingsChanged,
        props.onRelayout,
      ],
    );

    const graphElementRef = useRef<PlotlyGraphElement | null>(null);
    const resizeCleanupRef = useRef<(() => void) | null>(null);
    const lifecycleActiveRef = useRef(false);
    const latestRenderRef = useRef<LatestPlotlyRender>(pendingRender);
    const committedRenderRef = useRef<PlotlyRenderIdentity | null>(null);
    const pendingRenderQueueRef = useRef<(LatestPlotlyRender & PendingPlotlyRender)[]>([]);
    useLayoutEffect(() => {
      latestRenderRef.current = pendingRender;
      const previousRender = committedRenderRef.current;
      if (
        previousRender === null ||
        previousRender.data !== pendingRender.data ||
        previousRender.layout !== pendingRender.layout
      ) {
        pendingRenderQueueRef.current.push(pendingRender);
      }
      committedRenderRef.current = pendingRender;
    }, [pendingRender]);

    const reportError = useCallback((error: Error) => {
      latestRenderRef.current.onError(error);
    }, []);

    const releaseLifecycle = useCallback(() => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      graphElementRef.current = null;
      if (!lifecycleActiveRef.current) return;
      lifecycleActiveRef.current = false;
      perfCollector.chartListenerRemoved();
      perfCollector.chartInstanceUnmounted();
    }, []);

    const activateLifecycle = useCallback(
      (graphElement: PlotlyGraphElement) => {
        graphElementRef.current = graphElement;
        if (lifecycleActiveRef.current) return;
        lifecycleActiveRef.current = true;
        perfCollector.chartInstanceMounted();
        perfCollector.chartListenerAdded();

        const resizeTarget = graphElement.parentElement ?? graphElement;
        resizeCleanupRef.current = observePlotlyResize(resizeTarget, () => {
          const isCurrentGraph = () =>
            lifecycleActiveRef.current && graphElementRef.current === graphElement;
          if (!isCurrentGraph()) return;
          void Promise.resolve()
            .then(() => {
              if (!isCurrentGraph()) return;
              return Plotly.Plots.resize(graphElement);
            })
            .then(() => {
              if (isCurrentGraph()) perfCollector.chartResized();
            })
            .catch((error) => {
              if (!isCurrentGraph()) return;
              reportError(error instanceof Error ? error : new Error("Chart resize failed"));
            });
        });
      },
      [reportError],
    );

    useEffect(() => releaseLifecycle, [releaseLifecycle]);

    useImperativeHandle(
      ref,
      () => ({
        async exportPng() {
          const graphElement = graphElementRef.current;
          if (graphElement === null) throw new Error("No chart is available to export");
          return Plotly.toImage(graphElement, {
            format: "png",
            width: null,
            height: null,
          });
        },
      }),
      [],
    );

    // react-plotly serializes Plotly.react calls, but each queued call reads its latest props.
    // Correlate the stable raw event by datarevision so unrelated resize events cannot consume
    // a render; the captured update callback is only a fallback when raw afterplot is absent.
    const handleAfterPlot = useCallback(() => {
      const graphElement = graphElementRef.current;
      if (graphElement?.data === undefined || graphElement.layout === undefined) return;
      const rendered = { data: graphElement.data, layout: graphElement.layout };
      const consumed = consumeNextPlotlyAfterPlot(
        pendingRenderQueueRef.current,
        rendered,
        latestRenderRef.current,
      );
      if (consumed === undefined) return;
      consumed.expected.onAfterPlot({
        renderedToken: renderToken(rendered.layout),
        matchesLatestInputs: consumed.matchesLatestInputs,
      });
    }, []);

    const handleInitialized = useCallback(
      (figure: Readonly<Figure>, graphElement: Readonly<HTMLElement>) => {
        activateLifecycle(graphElement as PlotlyGraphElement);
        const rendered = { data: figure.data, layout: figure.layout };
        const matchesLatestInputs = consumePlotlyUpdateFallback(
          pendingRenderQueueRef.current,
          pendingRender,
          rendered,
          latestRenderRef.current,
        );
        if (matchesLatestInputs !== undefined) {
          pendingRender.onAfterPlot({
            renderedToken: renderToken(rendered.layout),
            matchesLatestInputs,
          });
        }
      },
      [activateLifecycle, pendingRender],
    );

    const handleUpdate = useCallback(
      (figure: Readonly<Figure>, graphElement: Readonly<HTMLElement>) => {
        graphElementRef.current = graphElement as PlotlyGraphElement;
        const rendered = { data: figure.data, layout: figure.layout };
        const matchesLatestInputs = consumePlotlyUpdateFallback(
          pendingRenderQueueRef.current,
          pendingRender,
          rendered,
          latestRenderRef.current,
        );
        if (matchesLatestInputs !== undefined) {
          pendingRender.onAfterPlot({
            renderedToken: renderToken(rendered.layout),
            matchesLatestInputs,
          });
        }
        if (isExpectedLatestPlotlyRender(rendered, pendingRender, latestRenderRef.current)) {
          latestRenderRef.current.onLegendSettingsChanged(buildLegendSettings(figure.data));
        }
      },
      [pendingRender],
    );

    const handleRelayout = useCallback((event: Readonly<PlotRelayoutEvent>) => {
      const patch = normalizeRelayoutEvent(event);
      if (hasRelayoutChanges(patch)) latestRenderRef.current.onRelayout(patch);
    }, []);

    const handlePurge = useCallback(() => {
      pendingRenderQueueRef.current.length = 0;
      committedRenderRef.current = null;
      releaseLifecycle();
    }, [releaseLifecycle]);

    const handleError = useCallback((error: Readonly<Error>) => {
      pendingRenderQueueRef.current.shift();
      reportError(error);
    }, [reportError]);

    return (
      <div style={plotHostStyle}>
        <Plot
          className={PLOTLY_CHART_CLASS_NAME}
          style={plotStyle}
          data={data}
          layout={layout}
          config={plotConfig}
          {...(props.revision === undefined ? {} : { revision: props.revision })}
          onInitialized={handleInitialized}
          onUpdate={handleUpdate}
          onPurge={handlePurge}
          onAfterPlot={handleAfterPlot}
          onRelayout={handleRelayout}
          onError={handleError}
        />
      </div>
    );
  }),
);

export default PlotlyChart;
