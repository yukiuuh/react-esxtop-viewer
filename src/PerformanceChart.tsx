import { CdsAlert, CdsAlertGroup } from "@cds/react/alert";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import PlotlyChart, {
  buildLegendSettings,
  hasSameLegendSettings,
  PLOTLY_CHART_CLASS_NAME,
  reconcileLegendSettings,
} from "./adapters/plotlyAdapter";
import type {
  LegendSetting,
  PlotlyChartHandle,
  PlotlyChartRenderEvent,
} from "./adapters/plotlyAdapter";
import { plotStamp, plotTime, type Interval } from "./timeSlice";
import { exportChartImage } from "./chartExport";
import { applyRelayoutToChartLayout, createBaseChartLayout, mergeChartLayout } from "./chartLayout";
import type { ChartLayout, ChartRelayoutPatch } from "./chartLayout";
import {
  completeChartRenderMeasurement,
  type ChartRenderCompletionState,
  type ChartRenderMeasurement,
} from "./chartRenderCompletion";
import { buildBaseSeries, buildChartTitle, buildSeriesListSignature } from "./chartSeries";
import type { DatasetId, MetricColumnStore } from "./models/dataset";
import {
  activePerfDatasetId,
  activePerfSessionId,
  perfCollector,
  recordPerfDuration,
} from "./perf/collector";
import type { TreeNode } from "./TreeNode";
import { isChartableNode } from "./TreeNode";

export type { LegendSetting } from "./adapters/plotlyAdapter";

type Props = {
  previewing?: boolean;
  axisRange: Interval | undefined;
  onTimeZoom: (left: number, right: number) => void;
  onTimeReset: () => void;
  datasetId: DatasetId;
  node: TreeNode;
  metricStore: MetricColumnStore;
  metricField: readonly string[];
  renderMeasurementToken?: number;
  onRenderMeasured?: (stats: { token: number; seriesCount: number; pointCount: number }) => void;
};

export interface PerformanceChartHandle {
  exportToImage: () => Promise<void>;
}

const activeDatasetContext = () => {
  const datasetId = activePerfDatasetId();
  return datasetId === undefined ? {} : { datasetId };
};

const PerformanceChart = memo(
  forwardRef<PerformanceChartHandle, Props>((props, ref) => {
    const {
      datasetId,
      onTimeZoom,
      axisRange,
      previewing,
      onTimeReset,
      node,
      metricStore,
      metricField,
      renderMeasurementToken,
      onRenderMeasured,
    } = props;
    const hasNoData = !isChartableNode(node);
    const plotlyChartRef = useRef<PlotlyChartHandle>(null);
    const chartStartedAtMs = useRef(performance.now());
    const activeRenderToken = useRef<number | undefined>(renderMeasurementToken);
    const latestRenderToken = useRef<number | undefined>(renderMeasurementToken);
    const renderCompletionState = useRef<ChartRenderCompletionState>({});
    latestRenderToken.current = renderMeasurementToken;
    if (activeRenderToken.current !== renderMeasurementToken) {
      activeRenderToken.current = renderMeasurementToken;
      chartStartedAtMs.current = performance.now();
    }

    const [exportFailed, setExportFailed] = useState(false);
    useEffect(() => setExportFailed(false), [datasetId, node]);

    const exportToImage = useCallback(async () => {
      if (hasNoData) return;
      setExportFailed(false);
      const exportStartedAtMs = performance.now();
      try {
        await exportChartImage({
          render: async () => {
            const chart = plotlyChartRef.current;
            if (chart === null) throw new Error("No chart is available to export");
            return chart.exportPng();
          },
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
        setExportFailed(true);
        console.error("Chart export failed:", error);
        throw error;
      }
    }, [hasNoData]);

    useImperativeHandle(ref, () => ({ exportToImage }), [exportToImage]);

    const title = useMemo(() => buildChartTitle(node, metricField), [node, metricField]);
    const chartViewSignature = useMemo(
      () => JSON.stringify([datasetId, buildSeriesListSignature(node)]),
      [datasetId, node],
    );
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
    const previousChartViewSignatureRef = useRef(chartViewSignature);
    const chartViewChanged = previousChartViewSignatureRef.current !== chartViewSignature;

    useLayoutEffect(() => {
      if (previewing || previousChartViewSignatureRef.current === chartViewSignature) return;
      previousChartViewSignatureRef.current = chartViewSignature;
      setLegendSettings(defaultLegendSettings);
      setLayout(baseLayout);
    }, [baseLayout, chartViewSignature, defaultLegendSettings, previewing]);

    useEffect(() => {
      if (previewing) return;
      setLegendSettings((previousSettings) =>
        reconcileLegendSettings(previousSettings, defaultLegendSettings),
      );
    }, [defaultLegendSettings, previewing]);

    const pointCount = useMemo(
      () => baseSeries.reduce((total, series) => total + series.y.length, 0),
      [baseSeries],
    );
    const plotLayout = useMemo<ChartLayout>(() => {
      const value = mergeChartLayout(chartViewChanged ? baseLayout : layout, baseLayout);
      if (!axisRange)
        return { ...value, xaxis: { ...value.xaxis, type: "category", autorange: true } };
      const [from, to] = axisRange;
      const pad = from === to ? 500 : 0;
      const span = to - from;
      const tickformat =
        span >= 864000000
          ? "%m/%d/%Y"
          : span >= 1200000
            ? "%H:%M\n%m/%d/%Y"
            : span >= 8000
              ? "%H:%M:%S\n%m/%d/%Y"
              : "%H:%M:%S.%L\n%m/%d/%Y";
      return {
        ...value,
        xaxis: {
          ...value.xaxis,
          type: "date",
          autorange: false,
          nticks: 0,
          range: [plotStamp(from - pad), plotStamp(to + pad)],
          tickformat,
          hoverformat: "%m/%d/%Y %H:%M:%S.%L",
        },
      };
    }, [baseLayout, chartViewChanged, layout, axisRange]);
    const renderMeasurement = useMemo<ChartRenderMeasurement | undefined>(() => {
      if (hasNoData || renderMeasurementToken === undefined) return undefined;

      const startedAtMs = chartStartedAtMs.current;
      const sessionId = activePerfSessionId();
      const datasetContext = activeDatasetContext();
      const seriesCount = baseSeries.length;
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
          onRenderMeasured?.({ token: renderMeasurementToken, seriesCount, pointCount });
        },
      };
    }, [baseSeries.length, hasNoData, onRenderMeasured, pointCount, renderMeasurementToken]);

    const handleAfterPlot = useCallback(
      (event: PlotlyChartRenderEvent) => {
        completeChartRenderMeasurement(
          renderMeasurement,
          event.renderedToken,
          latestRenderToken.current,
          event.matchesLatestInputs,
          renderCompletionState.current,
        );
      },
      [renderMeasurement],
    );

    const handleLegendSettingsChanged = useCallback(
      (nextSettings: LegendSetting[]) => {
        if (previewing) return;
        setLegendSettings((previousSettings) =>
          hasSameLegendSettings(previousSettings, nextSettings) ? previousSettings : nextSettings,
        );
      },
      [previewing],
    );

    const handleRelayout = useCallback(
      (patch: ChartRelayoutPatch) => {
        const { xAutorange, xRangeStart, xRangeEnd, ...vertical } = patch;
        if (xAutorange) onTimeReset();
        else if (xRangeStart !== undefined && xRangeEnd !== undefined)
          onTimeZoom(plotTime(xRangeStart), plotTime(xRangeEnd));
        setLayout((previousLayout) => applyRelayoutToChartLayout(previousLayout, vertical));
      },
      [onTimeReset, onTimeZoom],
    );

    const committedStore = useRef(metricStore);
    useLayoutEffect(() => {
      if (previewing || committedStore.current === metricStore) return;
      committedStore.current = metricStore;
      setLayout((current) =>
        current.yaxis?.range ? applyRelayoutToChartLayout(current, { yAutorange: true }) : current,
      );
    }, [metricStore, previewing]);

    const handlePlotError = useCallback((error: Error) => {
      perfCollector.recordError(error.message);
      console.error("Plotly render failed:", error);
    }, []);

    if (hasNoData) return <div className={PLOTLY_CHART_CLASS_NAME}></div>;

    return (
      <>
        <PlotlyChart
          ref={plotlyChartRef}
          onExportPng={exportToImage}
          series={baseSeries}
          legendSettings={chartViewChanged ? defaultLegendSettings : legendSettings}
          layout={plotLayout}
          {...(renderMeasurementToken === undefined ? {} : { revision: renderMeasurementToken })}
          onAfterPlot={handleAfterPlot}
          onLegendSettingsChanged={handleLegendSettingsChanged}
          onRelayout={handleRelayout}
          onError={handlePlotError}
        />
        {exportFailed && (
          <CdsAlertGroup
            status="danger"
            style={{ position: "absolute", inset: "auto 1rem 1rem", zIndex: 1 }}
          >
            <CdsAlert role="alert" closable onCloseChange={() => setExportFailed(false)}>
              Could not save the PNG. Check the destination and try exporting again.
            </CdsAlert>
          </CdsAlertGroup>
        )}
      </>
    );
  }),
);

export default PerformanceChart;
