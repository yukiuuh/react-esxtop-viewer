import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, memo } from "react";
import Plotly from "plotly.js-dist-min";
import createPlotlyComponentModule from "react-plotly.js/factory.js";
import type { TreeNode } from "./TreeNode";
import type { MetricColumn } from "./models/dataset";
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
  metricColumns: readonly MetricColumn[];
  metricField: readonly string[];
  splitPosition: number;
  renderMeasurementToken?: number;
  onRenderMeasured?: (stats: { token: number; seriesCount: number; pointCount: number }) => void;
};

export interface PerformanceChartHandle {
  exportToImage: () => Promise<void>;
}

const chartDivId = "plotlyChart";

const activeDatasetContext = () => {
  const datasetId = activePerfDatasetId();
  return datasetId === undefined ? {} : { datasetId };
};

const PerformanceChart = memo(
  forwardRef<PerformanceChartHandle, Props>((props, ref) => {
    const {
      node,
      metricColumns,
      metricField,
      splitPosition,
      renderMeasurementToken,
      onRenderMeasured,
    } = props;
    const hasNoData = node.field_index == -1 && !node.children.some((n) => n.field_index != -1);
    const chartStartedAtMs = useRef(performance.now());
    const activeRenderToken = useRef<number | undefined>(renderMeasurementToken);
    const measuredAfterPlotToken = useRef<number | undefined>();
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
      const series = buildBaseSeries(node, metricColumns);
      recordPerfDuration("chart.buildSeries", startedAtMs, {
        sessionId: activePerfSessionId(),
        ...activeDatasetContext(),
        seriesCount: series.length,
      });
      return series;
    }, [node, metricColumns]);
    const defaultLegendSettings = useMemo(() => buildLegendSettings(baseSeries), [baseSeries]);
    const [legendSettings, setLegendSettings] = useState<LegendSetting[]>(defaultLegendSettings);
    const baseLayout = useMemo(() => createBaseChartLayout(title), [title]);
    const [layout, setLayout] = useState<ChartLayout>(baseLayout);

    useEffect(() => {
      setLegendSettings((previousSettings) =>
        reconcileLegendSettings(previousSettings, defaultLegendSettings),
      );
    }, [defaultLegendSettings]);

    useEffect(() => {
      setLayout((previousLayout) => mergeChartLayout(previousLayout, baseLayout));
    }, [baseLayout]);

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

    useEffect(() => {
      if (!renderMeasurementToken || !onRenderMeasured) {
        return;
      }

      const frameId = requestAnimationFrame(() => {
        onRenderMeasured({
          token: renderMeasurementToken,
          seriesCount: selectedData.length,
          pointCount,
        });
      });

      return () => cancelAnimationFrame(frameId);
    }, [onRenderMeasured, pointCount, renderMeasurementToken, selectedData.length]);

    if (hasNoData) return <div id={chartDivId}></div>;

    return (
      <Plot
        divId={chartDivId}
        style={{ width: "100%", height: "100%" }}
        data={selectedData}
        layout={layout}
        config={{ responsive: true, modeBarButtonsToRemove: ["toImage"] }}
        useResizeHandler
        onAfterPlot={() => {
          if (
            renderMeasurementToken === undefined ||
            measuredAfterPlotToken.current === renderMeasurementToken
          ) {
            return;
          }
          measuredAfterPlotToken.current = renderMeasurementToken;
          recordPerfDuration("chart.afterPlot", chartStartedAtMs.current, {
            sessionId: activePerfSessionId(),
            ...activeDatasetContext(),
            seriesCount: selectedData.length,
            pointCount,
          });
          perfCollector.checkpoint({
            checkpoint: "chart.afterPlot",
            sessionId: activePerfSessionId(),
            ...activeDatasetContext(),
          });
          perfCollector.endScope("chart", activePerfSessionId());
        }}
        onUpdate={(figure) => {
          const nextLegendSettings = buildLegendSettings(figure.data);
          if (JSON.stringify(nextLegendSettings) != JSON.stringify(legendSettings)) {
            setLegendSettings(nextLegendSettings);
          }
        }}
        onRelayout={(event) => {
          setLayout((previousLayout) =>
            applyRelayoutToChartLayout(previousLayout, normalizeRelayoutEvent(event)),
          );
        }}
      />
    );
  }),
);

export default PerformanceChart;
