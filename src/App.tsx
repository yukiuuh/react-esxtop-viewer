import "@cds/core/global.css"; // pre-minified version breaks
import "@cds/core/icon/register.js";
import "@cds/core/styles/theme.dark.css"; // pre-minified version breaks
import { CdsButton } from "@cds/react/button";
import { CdsDivider } from "@cds/react/divider";
import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import "./App.css";
import { useTimeSlices, usePlotPreview, type SlicePreview } from "./hooks/useTimeSlices";
import TimeSliceDialog from "./TimeSliceDialog";
import ExportCsv from "./ExportCsv";
import "./TimeSlice.css";

import { appReducer, initialState } from "./appState";
import FileLoader from "./FileLoader";
import Header from "./Header";
import { useFileLoadSession } from "./hooks/useFileLoadSession";
import { useMetricViewPerf } from "./hooks/useMetricViewPerf";
import LoadingOverlay from "./LoadingOverlay";
import {
  createMetricSelection,
  datasetBrowserResetKey,
  resolveMetricSelection,
} from "./metricSelection";
import MultiFileMetricBrowser, { MultiFileMetricBrowserHandle } from "./MultiFileMetricBrowser";
import Settings, { readImportPreferences, type ImportPreferences } from "./Settings";
import type { Dataset, DatasetId } from "./models/dataset";
import PerformanceChart, { PerformanceChartHandle } from "./PerformanceChart";
import { activePerfSessionId, perfCollector, recordPerfDuration } from "./perf/collector";
import { findPerfMetricNode, verifyParsedDataset } from "./perf/driver";
import { getDatasetMetricFields } from "./services/fileLoadService";
import SplitPane from "./SplitPane";
import { filterTree, isChartableNode, findTreeNodeByPath, type TreeNode } from "./TreeNode";

const App: React.FC = () => {
  const [state, dispatch] = useReducer(appReducer, initialState);

  const performanceChartRef = useRef<PerformanceChartHandle>(null);
  const metricBrowserRef = useRef<MultiFileMetricBrowserHandle>(null);
  const datasetsRef = useRef(state.datasets);
  datasetsRef.current = state.datasets;
  const renderMeasurementTokenRef = useRef(state.renderMeasurementToken);
  renderMeasurementTokenRef.current = Math.max(
    renderMeasurementTokenRef.current,
    state.renderMeasurementToken,
  );
  const nextRenderMeasurementToken = useCallback((): number => {
    const nextToken = renderMeasurementTokenRef.current + 1;
    if (!Number.isSafeInteger(nextToken)) {
      throw new Error("Chart render measurement token exhausted its safe integer range");
    }
    renderMeasurementTokenRef.current = nextToken;
    return nextToken;
  }, []);
  const metricViewPerf = useMetricViewPerf();
  const metricViewPerfRef = useRef(metricViewPerf);
  metricViewPerfRef.current = metricViewPerf;
  const resetMetricViewPerf = useCallback(() => metricViewPerfRef.current.reset(), []);
  const handleFileChange = useFileLoadSession(dispatch, resetMetricViewPerf);
  const handleFilterKeywordChange = useCallback((filterKeyword: string) => {
    dispatch({ type: "set-filter-keyword", filterKeyword });
  }, []);

  const [preferences, setPreferences] = useState(readImportPreferences);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [sliceOpen, setSliceOpen] = useState(false);
  const [preview, setPreview] = useState<SlicePreview | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const lastPaths = useRef(new Map<string, string>());
  const saveSettings = (next: ImportPreferences) => {
    setSettingsOpen(false);
    setPreferences(next);
    if (files.length) void handleFileChange(files, next);
  };

  const resolvedSelection = useMemo(
    () => resolveMetricSelection(state.datasets, state.selection),
    [state.datasets, state.selection],
  );
  const selectedDataset = focused
    ? state.datasets.find((d) => d.source.id === focused)
    : resolvedSelection?.dataset;
  const selectedNode =
    selectedDataset === resolvedSelection?.dataset ? (resolvedSelection?.node ?? null) : null;
  const time = useTimeSlices(state.datasets, selectedDataset, files);
  const resetSlices = time.clear;
  const loadSelection = useCallback(
    (selected: File[]) => {
      setPreview(null);
      setSliceOpen(false);
      setFocused(null);
      lastPaths.current.clear();
      resetSlices();
      setFiles(selected);
      void handleFileChange(selected, preferences);
    },
    [handleFileChange, preferences, resetSlices],
  );
  const plot = usePlotPreview(time, preview);
  const currentMetricField = useMemo(() => getDatasetMetricFields(plot.file), [plot.file]);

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
      numericColumn(datasetIndex, columnIndex) {
        const values = datasetsRef.current[datasetIndex]?.metricStore.getColumn(columnIndex);
        return values instanceof Float64Array ? values : undefined;
      },
      selectMetric(kind, ordinal) {
        const dataset = datasetsRef.current[0];
        if (!dataset) return false;
        const node = findPerfMetricNode(dataset.metricFieldTree, kind, ordinal);
        if (!node) return false;

        const nextToken = nextRenderMeasurementToken();
        perfCollector.beginScope({
          scope: "chart",
          sessionId: activePerfSessionId(),
          datasetId: dataset.source.id,
        });
        metricViewPerfRef.current.beginMeasurement({
          token: nextToken,
          startedAtMs: performance.now(),
          fileName: dataset.source.fileName,
          nodePath: node.path,
          fieldIndex: node.field_index,
        });
        dispatch({
          type: "select-node",
          selection: createMetricSelection(dataset.source.id, node),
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
        const dataset = datasetsRef.current[0];
        return dataset ? verifyParsedDataset(dataset, fieldIndexes) : null;
      },
      async exportChart() {
        const chart = performanceChartRef.current;
        if (!chart) throw new Error("No chart is available to export");
        await chart.exportToImage();
      },
      datasets() {
        return datasetsRef.current.map((dataset) => ({
          id: dataset.source.id,
          fileName: dataset.source.fileName,
          rowCount: dataset.metricStore.rowCount,
          fieldCount: dataset.metricField.length,
        }));
      },
    };

    return () => {
      delete window.__ESXTOP_PERF_DRIVER__;
    };
  }, [nextRenderMeasurementToken]);
  const browserResetKey = useMemo(
    () => datasetBrowserResetKey(state.datasets.map((dataset) => dataset.source.id)),
    [state.datasets],
  );
  const handleSplitPositionChanged = useCallback((splitPosition: number) => {
    perfCollector.splitPositionCommitted();
    dispatch({ type: "set-split-position", splitPosition });
  }, []);

  const handleMetricSelected = useCallback(
    (node: TreeNode, datasetId: DatasetId) => {
      if (!isChartableNode(node)) return;

      setFocused(null);
      lastPaths.current.set(datasetId, node.path);
      const nextToken = nextRenderMeasurementToken();
      const dataset = datasetsRef.current.find((candidate) => candidate.source.id === datasetId);
      if (!dataset) return;

      perfCollector.beginScope({
        scope: "chart",
        sessionId: activePerfSessionId(),
        datasetId: dataset.source.id,
      });
      metricViewPerfRef.current.beginMeasurement({
        token: nextToken,
        startedAtMs: performance.now(),
        fileName: dataset.source.fileName,
        nodePath: node.path,
        fieldIndex: node.field_index,
      });
      dispatch({
        type: "select-node",
        selection: createMetricSelection(dataset.source.id, node),
        renderMeasurementToken: nextToken,
      });
    },
    [nextRenderMeasurementToken],
  );

  const metricForFile = useCallback(
    (dataset: Dataset) => {
      const id = dataset.source.id;
      const nodePath = lastPaths.current.get(id) ?? selectedNode?.path;
      const tree = dataset.metricFieldTree;
      let node = nodePath ? findTreeNodeByPath(tree, nodePath) : null;
      // An equivalent counter can be under a different, unambiguous host root.
      if (
        !node &&
        nodePath &&
        tree.children.length === 1 &&
        selectedDataset?.metricFieldTree.children.length === 1
      ) {
        const [, ...path] = nodePath.split(" > ");
        node = findTreeNodeByPath(tree, [tree.children[0]!.id, ...path].join(" > "));
      }
      return node && isChartableNode(node) ? node : null;
    },
    [selectedDataset, selectedNode],
  );

  const plotNode = useMemo(
    () => (plot.file && plot.file !== time.source ? metricForFile(plot.file) : selectedNode),
    [plot.file, time.source, selectedNode, metricForFile],
  );

  const focusFile = (id: string) => {
    const dataset = state.datasets.find((d) => d.source.id === id);
    if (!dataset) return;
    const tree = dataset.metricFieldTree;
    const node = metricForFile(dataset);
    if (node) {
      metricBrowserRef.current?.expandTo(id, node.path);
      handleMetricSelected(node, id);
    } else {
      setFocused(id);
      metricBrowserRef.current?.expandTo(id, (tree.children[0]?.path ?? "") + " > ");
    }
  };
  const closeSlice = () => {
    setPreview(null);
    setSliceOpen(false);
    document.getElementById("slice-action")?.focus();
  };
  const handleExportToImage = useCallback(() => {
    void performanceChartRef.current?.exportToImage();
  }, []);

  const handleMetricViewRendered = useCallback(
    (stats: { token: number; seriesCount: number; pointCount: number }) => {
      metricViewPerfRef.current.completeMeasurement(stats);
    },
    [],
  );

  return (
    <div className="main-container">
      <Header
        onFilterKeywordChange={handleFilterKeywordChange}
        onSettings={() => setSettingsOpen(true)}
        sliceActive={time.sliced}
        sliceTitle={
          time.source
            ? [
                time.shared ? "Shared time slice" : "Time slice",
                time.date,
                time.format(time.range[0]) + " – " + time.format(time.range[1]),
                time.zone,
              ]
                .filter(Boolean)
                .join(" ")
            : "Time slice"
        }
        onSlice={time.source && time.points.length ? () => setSliceOpen(true) : undefined}
        appVersion={import.meta.env.VITE_APP_VERSION}
      />
      <div cds-layout="horizontal align:stretch" style={{ height: "100%" }}>
        <div cds-layout="vertical align:stretch" style={{ height: "100%" }}>
          <div cds-layout="horizontal align:stretch gap:md wrap:none">
            <SplitPane initPosition={20} onPositionChanged={handleSplitPositionChanged}>
              <MultiFileMetricBrowser
                ref={metricBrowserRef}
                loading={state.loading}
                datasets={filteredDatasets}
                resetKey={browserResetKey}
                selection={selectedNode ? state.selection : null}
                onSelectedChange={handleMetricSelected}
              />
              {plotNode && plot.file && plot.store ? (
                plot.store.rowCount || plot.previewing ? (
                  <PerformanceChart
                    axisRange={plot.axis}
                    previewing={plot.previewing}
                    onTimeZoom={time.zoom}
                    onTimeReset={time.reset}
                    ref={performanceChartRef}
                    datasetId={plot.file.source.id}
                    node={plotNode}
                    metricStore={plot.store}
                    metricField={currentMetricField}
                    renderMeasurementToken={state.renderMeasurementToken}
                    onRenderMeasured={handleMetricViewRendered}
                  />
                ) : (
                  <div className="ts-empty">
                    <span>No samples in this time range for {plot.file.source.fileName}.</span>
                    <CdsButton
                      size="sm"
                      action="outline"
                      onClick={() => (time.shared ? time.restoreIndividual() : time.reset())}
                    >
                      {time.shared ? "Use individual ranges" : "Reset range"}
                    </CdsButton>
                  </div>
                )
              ) : (focused || plot.previewing) && plot.file ? (
                <div className="ts-empty">Select a metric in {plot.file.source.fileName}.</div>
              ) : (
                <></>
              )}
            </SplitPane>
          </div>
          <CdsDivider orientation="horizontal" cds-layout="align:shrink"></CdsDivider>
          <div cds-layout="align:shrink m:sm">
            <div className="ts-actions" cds-layout="horizontal gap:md align:vertical-center">
              <FileLoader
                status={state.fileStatus}
                loading={state.loading}
                onChangeFiles={loadSelection}
              />
              <CdsButton
                data-testid="export-chart"
                cds-layout="align:right"
                action="outline"
                size="sm"
                disabled={!selectedNode || !time.count}
                onClick={handleExportToImage}
              >
                EXPORT PNG
              </CdsButton>
              <ExportCsv model={time} />
            </div>
          </div>
        </div>
      </div>
      {sliceOpen && time.source && (
        <TimeSliceDialog
          onPreview={setPreview}
          model={time}
          initialFile={time.source}
          onFile={focusFile}
          close={closeSlice}
        />
      )}
      {settingsOpen && (
        <Settings
          preferences={preferences}
          onClose={() => setSettingsOpen(false)}
          onSave={saveSettings}
        />
      )}
      <LoadingOverlay message={state.loadingMessage} loading={state.loading} />
    </div>
  );
};

export default App;
