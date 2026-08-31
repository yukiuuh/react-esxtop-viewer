import { ControlStatus } from "@cds/core/forms";
import "@cds/core/global.css"; // pre-minified version breaks
import "@cds/core/icon/register.js";
import "@cds/core/internal-components/split-handle/register.js";
import "@cds/core/styles/theme.dark.css"; // pre-minified version breaks
import { CdsButton } from "@cds/react/button";
import { CdsDivider } from "@cds/react/divider";
import React, { useEffect, useMemo, useReducer, useRef } from "react";
import "./App.css";
import FileLoader from "./FileLoader";
import Header from "./Header";
import { useFileLoadSession } from "./hooks/useFileLoadSession";
import { useMetricViewPerf } from "./hooks/useMetricViewPerf";
import LoadingOverlay from "./LoadingOverlay";
import MultiFileMetricBrowser, { MultiFileMetricBrowserHandle } from "./MultiFileMetricBrowser";
import { Dataset } from "./models/dataset";
import PerformanceChart, { PerformanceChartHandle } from "./PerformanceChart";
import { activePerfSessionId, perfCollector, recordPerfDuration } from "./perf/collector";
import { findPerfMetricNode, verifyParsedDataset } from "./perf/driver";
import { buildSeriesListSignature } from "./chartSeries";
import { getDatasetMetricColumns, getDatasetMetricFields } from "./services/fileLoadService";
import SplitPane from "./SplitPane";
import { filterTree, TreeNode } from "./TreeNode";

type AppState = {
  datasets: Dataset[];
  selectedDatasetIndex: number;
  selectedNode: TreeNode | null;
  loading: boolean;
  fileStatus: ControlStatus;
  filterKeyword: string;
  splitPosition: number;
  loadingMessage: string;
  renderMeasurementToken: number;
};

type AppAction =
  | { type: "set-filter-keyword"; filterKeyword: string }
  | { type: "set-split-position"; splitPosition: number }
  | { type: "set-loading-message"; loadingMessage: string }
  | { type: "start-loading" }
  | { type: "load-succeeded"; datasets: Dataset[] }
  | { type: "load-failed" }
  | { type: "clear-files" }
  | {
      type: "select-node";
      node: TreeNode;
      selectedDatasetIndex: number;
      renderMeasurementToken: number;
    };

const initialState: AppState = {
  datasets: [],
  selectedDatasetIndex: 0,
  selectedNode: null,
  loading: false,
  fileStatus: "neutral",
  filterKeyword: "",
  splitPosition: 20,
  loadingMessage: "",
  renderMeasurementToken: 0,
};

const appReducer = (state: AppState, action: AppAction): AppState => {
  switch (action.type) {
    case "set-filter-keyword":
      return { ...state, filterKeyword: action.filterKeyword };
    case "set-split-position":
      return { ...state, splitPosition: action.splitPosition };
    case "set-loading-message":
      return { ...state, loadingMessage: action.loadingMessage };
    case "start-loading":
      return {
        ...state,
        datasets: [],
        selectedDatasetIndex: 0,
        selectedNode: null,
        loading: true,
        fileStatus: "neutral",
        loadingMessage: "",
      };
    case "load-succeeded":
      return {
        ...state,
        datasets: action.datasets,
        loading: false,
        fileStatus: "success",
        loadingMessage: "",
      };
    case "load-failed":
      return {
        ...state,
        loading: false,
        fileStatus: "error",
        loadingMessage: "",
      };
    case "clear-files":
      return {
        ...state,
        datasets: [],
        selectedDatasetIndex: 0,
        selectedNode: null,
        loading: false,
        fileStatus: "neutral",
        loadingMessage: "",
      };
    case "select-node":
      return {
        ...state,
        selectedNode: action.node,
        selectedDatasetIndex: action.selectedDatasetIndex,
        renderMeasurementToken: action.renderMeasurementToken,
      };
    default:
      return state;
  }
};

const App: React.FC = () => {
  const [state, dispatch] = useReducer(appReducer, initialState);

  const performanceChartRef = useRef<PerformanceChartHandle>(null);
  const metricBrowserRef = useRef<MultiFileMetricBrowserHandle>(null);
  const metricViewPerf = useMetricViewPerf();
  const handleFileChange = useFileLoadSession(dispatch, () => metricViewPerf.reset());

  const currentMetricField = useMemo(
    () => getDatasetMetricFields(state.datasets[state.selectedDatasetIndex]),
    [state.datasets, state.selectedDatasetIndex],
  );
  const currentMetricColumns = useMemo(
    () => getDatasetMetricColumns(state.datasets[state.selectedDatasetIndex]),
    [state.datasets, state.selectedDatasetIndex],
  );

  const filteredDatasets = useMemo(() => {
    const startedAtMs = performance.now();
    if (!state.filterKeyword) {
      recordPerfDuration("tree.filter", startedAtMs);
      return state.datasets;
    }
    const filtered = state.datasets.map((dataset) => ({
      ...dataset,
      metricFieldTree: filterTree(dataset.metricFieldTree, state.filterKeyword),
    }));
    recordPerfDuration("tree.filter", startedAtMs);
    return filtered;
  }, [state.datasets, state.filterKeyword]);

  useEffect(() => {
    const metricStoreEstimatedBytes = state.datasets.reduce(
      (total, dataset) => total + dataset.metricStore.estimatedBytes,
      0,
    );
    perfCollector.setDatasetCount(state.datasets.length);
    perfCollector.checkpoint({
      checkpoint: state.datasets.length === 0 ? "dataset.cleared" : "dataset.committed",
      sessionId: activePerfSessionId(),
      metricStoreEstimatedBytes,
    });
  }, [state.datasets]);

  useEffect(() => {
    if (import.meta.env.VITE_ESXTOP_PERF !== "1") return;

    window.__ESXTOP_PERF_DRIVER__ = {
      buildIdentity() {
        return import.meta.env.VITE_ESXTOP_PERF_BUILD_ID ?? "";
      },
      selectMetric(kind) {
        const dataset = state.datasets[0];
        if (!dataset) return false;
        const node = findPerfMetricNode(dataset.metricFieldTree, kind);
        if (!node) return false;

        const nextToken = state.renderMeasurementToken + 1;
        perfCollector.beginScope({
          scope: "chart",
          sessionId: activePerfSessionId(),
          datasetId: dataset.fileName,
        });
        metricViewPerf.beginMeasurement({
          token: nextToken,
          startedAtMs: performance.now(),
          fileName: dataset.fileName,
          nodePath: node.path,
          fieldIndex: node.field_index,
        });
        dispatch({
          type: "select-node",
          node,
          selectedDatasetIndex: 0,
          renderMeasurementToken: nextToken,
        });
        return true;
      },
      expandMetricTree() {
        return metricBrowserRef.current?.expandAll() ?? false;
      },
      metricRowCount() {
        return metricBrowserRef.current?.rowCount() ?? 0;
      },
      async verifyDataset(fieldIndexes) {
        const dataset = state.datasets[0];
        return dataset ? verifyParsedDataset(dataset, fieldIndexes) : null;
      },
      async exportChart() {
        const chart = performanceChartRef.current;
        if (!chart) throw new Error("No chart is available to export");
        await chart.exportToImage();
      },
      datasets() {
        return state.datasets.map((dataset) => ({
          fileName: dataset.fileName,
          rowCount: dataset.metricStore.rowCount,
          fieldCount: dataset.metricField.length,
        }));
      },
    };

    return () => {
      delete window.__ESXTOP_PERF_DRIVER__;
    };
  }, [metricViewPerf, state.datasets, state.renderMeasurementToken]);
  const browserResetKey = useMemo(
    () => state.datasets.map((dataset) => dataset.fileName).join("|"),
    [state.datasets],
  );
  const chartResetKey = state.selectedNode
    ? JSON.stringify([
        state.selectedDatasetIndex,
        state.datasets[state.selectedDatasetIndex]?.fileName ?? "none",
        buildSeriesListSignature(state.selectedNode),
      ])
    : "none";

  const handleExportToImage = () => {
    void performanceChartRef.current?.exportToImage();
  };

  const handleMetricViewRendered = (stats: {
    token: number;
    seriesCount: number;
    pointCount: number;
  }) => {
    metricViewPerf.completeMeasurement(stats);
  };

  return (
    <div className="main-container">
      <Header
        onFilterKeywordChange={(filterKeyword) =>
          dispatch({ type: "set-filter-keyword", filterKeyword })
        }
        appVersion={import.meta.env.VITE_APP_VERSION}
      />
      <div cds-layout="horizontal align:stretch" style={{ height: "100%" }}>
        <div cds-layout="vertical align:stretch" style={{ height: "100%" }}>
          <div cds-layout="horizontal align:stretch gap:md wrap:none">
            <SplitPane
              initPosition={20}
              onPositionChanged={(splitPosition) =>
                dispatch({ type: "set-split-position", splitPosition })
              }
            >
              <MultiFileMetricBrowser
                ref={metricBrowserRef}
                loading={state.loading}
                datasets={filteredDatasets}
                resetKey={browserResetKey}
                onSelectedChange={(node, dataIndex) => {
                  const nextToken = state.renderMeasurementToken + 1;
                  const dataset = state.datasets[dataIndex];
                  perfCollector.beginScope({
                    scope: "chart",
                    sessionId: activePerfSessionId(),
                    datasetId: dataset?.fileName ?? `dataset-${dataIndex}`,
                  });
                  metricViewPerf.beginMeasurement({
                    token: nextToken,
                    startedAtMs: performance.now(),
                    fileName: dataset?.fileName ?? `dataset-${dataIndex}`,
                    nodePath: node.path,
                    fieldIndex: node.field_index,
                  });
                  dispatch({
                    type: "select-node",
                    node,
                    selectedDatasetIndex: dataIndex,
                    renderMeasurementToken: nextToken,
                  });
                }}
              />
              {state.selectedNode ? (
                <PerformanceChart
                  key={chartResetKey}
                  ref={performanceChartRef}
                  splitPosition={state.splitPosition}
                  node={state.selectedNode}
                  metricColumns={currentMetricColumns}
                  metricField={currentMetricField}
                  renderMeasurementToken={state.renderMeasurementToken}
                  onRenderMeasured={handleMetricViewRendered}
                />
              ) : (
                <></>
              )}
            </SplitPane>
          </div>
          <CdsDivider orientation="horizontal" cds-layout="align:shrink"></CdsDivider>
          <div cds-layout="align:shrink m:sm">
            <div cds-layout="horizontal gap:md align:vertical-center">
              <FileLoader
                status={state.fileStatus}
                loading={state.loading}
                onChangeFiles={handleFileChange}
              />
              <CdsButton
                data-testid="export-chart"
                cds-layout="align:right"
                action="outline"
                size="sm"
                disabled={!state.selectedNode}
                onClick={handleExportToImage}
              >
                EXPORT
              </CdsButton>
            </div>
          </div>
        </div>
      </div>
      <LoadingOverlay message={state.loadingMessage} loading={state.loading} />
    </div>
  );
};

export default App;
