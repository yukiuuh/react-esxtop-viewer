import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CSSProperties } from "react";
import Plotly from "plotly.js-dist-min";
import type { Config, PlotRelayoutEvent } from "plotly.js";
import createPlotlyComponentModule from "react-plotly.js/factory.js";
import type { Figure } from "react-plotly.js";
import type { TreeNode } from "./TreeNode";
import { isChartableNode } from "./TreeNode";
import type { MetricColumnStore } from "./models/dataset";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { isTauri } from "@tauri-apps/api/core";
import {
  applyLegendVisibility,
  buildBaseSeries,
  buildChartTitle,
  buildLegendSettings,
  reconcileLegendSettings,
} from "./chartSeries";
import type { LegendSetting } from "./chartSeries";
import {
  applyRelayoutToChartLayout,
  createBaseChartLayout,
  mergeChartLayout,
  normalizeRelayoutEvent,
} from "./chartLayout";
import type { ChartLayout } from "./chartLayout";
import {
  activePerfDatasetId,
  activePerfSessionId,
  perfCollector,
  recordPerfDuration,
} from "./perf/collector";
import { exportChartImage } from "./chartExport";
import {
  completeChartRenderMeasurement,
  type ChartRenderCompletionState,
  type ChartRenderMeasurement,
} from "./chartRenderCompletion";

const createPlotlyComponent =
  (
    createPlotlyComponentModule as {
      default?: typeof createPlotlyComponentModule;
    }
  ).default ?? createPlotlyComponentModule;
const Plot = createPlotlyComponent(Plotly);

export type { LegendSetting };

type Props = {
  node: TreeNode;
  metricStore: MetricColumnStore;
  metricField: readonly string[];
  splitPosition: number;
  renderMeasurementToken?: number;
  onRenderMeasured?: (stats: { token: number; seriesCount: number; pointCount: number }) => void;
};

export interface PerformanceChartHandle {
  exportToImage: () => Promise<void>;
}

const chartDivId = "plotlyChart";
const plotStyle = { width: "100%", height: "100%" } satisfies CSSProperties;
const plotConfig = {
  responsive: true,
  modeBarButtonsToRemove: ["toImage"],
} satisfies Partial<Config>;

const activeDatasetContext = () => {
  const datasetId = activePerfDatasetId();
  return datasetId === undefined ? {} : { datasetId };
};

const PerformanceChart = memo(
  forwardRef<PerformanceChartHandle, Props>((props, ref) => {
    const {
      node,
      metricStore,
      metricField,
      splitPosition,
      renderMeasurementToken,
      onRenderMeasured,
    } = props;
    const hasNoData = !isChartableNode(node);
    const chartStartedAtMs = useRef(performance.now());
    const activeRenderToken = useRef<number | undefined>(renderMeasurementToken);
    const latestRenderToken = useRef<number | undefined>(renderMeasurementToken);
    const renderCompletionState = useRef<ChartRenderCompletionState>({});
    latestRenderToken.current = renderMeasurementToken;
    if (activeRenderToken.current !== renderMeasurementToken) {
      activeRenderToken.current = renderMeasurementToken;
      chartStartedAtMs.current = performance.now();
    }
    useImperativeHandle(ref, () => ({
      async exportToImage() {
        if (hasNoData) return;
        const exportStartedAtMs = performance.now();
        try {
          await exportChartImage({
            render: () =>
              Plotly.toImage(chartDivId, {
                format: "png",
                width: null,
                height: null,
              }),
            loadBlob: async (dataUrl) => fetch(dataUrl).then((response) => response.blob()),
            persist: async (blob) => {
              if (isTauri()) {
                const path = await save({ defaultPath: "export.png" });
                if (path) {
                  const arrayBuffer = await blob.arrayBuffer();
                  await writeFile(path, new Blob([arrayBuffer]).stream());
                }
                return;
              }

              const link = document.createElement("a");
              link.download = "export.png";
              link.href = URL.createObjectURL(blob);
              link.click();
              URL.revokeObjectURL(link.href);
            },
          });
          recordPerfDuration("chart.export", exportStartedAtMs, {
            sessionId: activePerfSessionId(),
            ...activeDatasetContext(),
          });
          perfCollector.checkpoint({
            checkpoint: "chart.export",
            sessionId: activePerfSessionId(),
            ...activeDatasetContext(),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Chart export failed";
          perfCollector.recordError(message);
          console.error("Chart export failed:", error);
          throw error;
        }
      },
    }));

    useEffect(() => {
      Plotly.Plots.resize(chartDivId);
      perfCollector.chartResized();
    }, [splitPosition]);

    useEffect(() => {
      perfCollector.chartInstanceMounted();
      perfCollector.chartListenerAdded();
      return () => {
        latestRenderToken.current = undefined;
        renderCompletionState.current = {};
        const chartElement = document.getElementById(chartDivId);
        if (chartElement) {
          Plotly.purge(chartElement);
        }
        perfCollector.chartListenerRemoved();
        perfCollector.chartInstanceUnmounted();
      };
    }, []);

    const title = useMemo(() => buildChartTitle(node, metricField), [node, metricField]);
    const baseSeries = useMemo(() => {
      const startedAtMs = performance.now();
      chartStartedAtMs.current = startedAtMs;
      const series = buildBaseSeries(node, metricStore);
      recordPerfDuration("chart.buildSeries", startedAtMs, {
        sessionId: activePerfSessionId(),
        ...activeDatasetContext(),
        seriesCount: series.length,
      });
      return series;
    }, [node, metricStore]);
    const defaultLegendSettings = useMemo(() => buildLegendSettings(baseSeries), [baseSeries]);
    const [legendSettings, setLegendSettings] = useState<LegendSetting[]>(defaultLegendSettings);
    const baseLayout = useMemo(() => createBaseChartLayout(title), [title]);
    const [layout, setLayout] = useState<ChartLayout>(baseLayout);

    useEffect(() => {
      setLegendSettings((previousSettings) =>
        reconcileLegendSettings(previousSettings, defaultLegendSettings),
      );
    }, [defaultLegendSettings]);

    const selectedData = useMemo(
      () => applyLegendVisibility(baseSeries, legendSettings),
      [baseSeries, legendSettings],
    );
    const pointCount = useMemo(
      () =>
        selectedData.reduce((total, series) => {
          if (!series.y) {
            return total;
          }

          if (Array.isArray(series.y) || ArrayBuffer.isView(series.y)) {
            return total + series.y.length;
          }

          return total;
        }, 0),
      [selectedData],
    );

    const plotLayout = useMemo(
      () => ({
        ...mergeChartLayout(layout, baseLayout),
        ...(renderMeasurementToken === undefined
          ? {}
          : { datarevision: renderMeasurementToken }),
      }),
      [baseLayout, layout, renderMeasurementToken],
    );
    const renderMeasurement = useMemo<ChartRenderMeasurement | undefined>(() => {
      if (hasNoData || renderMeasurementToken === undefined) {
        return undefined;
      }

      const startedAtMs = chartStartedAtMs.current;
      const sessionId = activePerfSessionId();
      const datasetContext = activeDatasetContext();
      const seriesCount = selectedData.length;
      return {
        token: renderMeasurementToken,
        onComplete: () => {
          recordPerfDuration("chart.afterPlot", startedAtMs, {
            sessionId,
            ...datasetContext,
            seriesCount,
            pointCount,
          });
          perfCollector.checkpoint({
            checkpoint: "chart.afterPlot",
            sessionId,
            ...datasetContext,
          });
          perfCollector.endScope("chart", sessionId);
          onRenderMeasured?.({
            token: renderMeasurementToken,
            seriesCount,
            pointCount,
          });
        },
      };
    }, [hasNoData, onRenderMeasured, pointCount, renderMeasurementToken, selectedData.length]);

    const completeRenderedFigure = useCallback(
      (figure: Readonly<Figure>) => {
        const figureToken = figure.layout.datarevision;
        const renderedToken =
          typeof figureToken === "number" && Number.isSafeInteger(figureToken)
            ? figureToken
            : undefined;
        completeChartRenderMeasurement(
          renderMeasurement,
          renderedToken,
          latestRenderToken.current,
          figure.data === selectedData && figure.layout === plotLayout,
          renderCompletionState.current,
        );
      },
      [plotLayout, renderMeasurement, selectedData],
    );

    const handlePlotInitialized = useCallback(
      (figure: Readonly<Figure>) => {
        completeRenderedFigure(figure);
      },
      [completeRenderedFigure],
    );

    const handleUpdate = useCallback(
      (figure: Readonly<Figure>) => {
        const nextLegendSettings = buildLegendSettings(figure.data);
        setLegendSettings((previousSettings) =>
          JSON.stringify(nextLegendSettings) === JSON.stringify(previousSettings)
            ? previousSettings
            : nextLegendSettings,
        );
        completeRenderedFigure(figure);
      },
      [completeRenderedFigure],
    );

    const handleRelayout = useCallback((event: Readonly<PlotRelayoutEvent>) => {
      setLayout((previousLayout) =>
        applyRelayoutToChartLayout(previousLayout, normalizeRelayoutEvent(event)),
      );
    }, []);

    if (hasNoData) return <div id={chartDivId}></div>;

    return (
      <Plot
        divId={chartDivId}
        style={plotStyle}
        data={selectedData}
        layout={plotLayout}
        config={plotConfig}
        revision={renderMeasurementToken}
        useResizeHandler
        // react-plotly registers plot events after the first Plotly.react. Initialization and
        // component-driven update callbacks run after their Plotly.react and retain its inputs.
        onInitialized={handlePlotInitialized}
        onUpdate={handleUpdate}
        onRelayout={handleRelayout}
      />
    );
  }),
);

export default PerformanceChart;
