import type { ControlStatus } from "@cds/core/forms";
import { isSameMetricSelection } from "./metricSelection";
import type { MetricSelection } from "./metricSelection";
import type { Dataset } from "./models/dataset";

export type AppState = {
  datasets: Dataset[];
  selection: MetricSelection | null;
  loading: boolean;
  fileStatus: ControlStatus;
  filterKeyword: string;
  splitPosition: number;
  loadingMessage: string;
  renderMeasurementToken: number;
};

export type AppAction =
  | { type: "set-filter-keyword"; filterKeyword: string }
  | { type: "set-split-position"; splitPosition: number }
  | { type: "set-loading-message"; loadingMessage: string }
  | { type: "start-loading" }
  | { type: "load-succeeded"; datasets: Dataset[] }
  | { type: "load-failed" }
  | { type: "clear-files" }
  | {
      type: "select-node";
      selection: MetricSelection;
      renderMeasurementToken: number;
    };

export const initialState: AppState = {
  datasets: [],
  selection: null,
  loading: false,
  fileStatus: "neutral",
  filterKeyword: "",
  splitPosition: 20,
  loadingMessage: "",
  renderMeasurementToken: 0,
};

export const appReducer = (state: AppState, action: AppAction): AppState => {
  switch (action.type) {
    case "set-filter-keyword":
      return state.filterKeyword === action.filterKeyword
        ? state
        : { ...state, filterKeyword: action.filterKeyword };
    case "set-split-position":
      return state.splitPosition === action.splitPosition
        ? state
        : { ...state, splitPosition: action.splitPosition };
    case "set-loading-message":
      return state.loadingMessage === action.loadingMessage
        ? state
        : { ...state, loadingMessage: action.loadingMessage };
    case "start-loading":
      if (
        state.datasets.length === 0 &&
        state.selection === null &&
        state.loading &&
        state.fileStatus === "neutral" &&
        state.loadingMessage === ""
      ) {
        return state;
      }
      return {
        ...state,
        datasets: [],
        selection: null,
        loading: true,
        fileStatus: "neutral",
        loadingMessage: "",
      };
    case "load-succeeded":
      if (
        state.datasets === action.datasets &&
        !state.loading &&
        state.fileStatus === "success" &&
        state.loadingMessage === ""
      ) {
        return state;
      }
      return {
        ...state,
        datasets: action.datasets,
        loading: false,
        fileStatus: "success",
        loadingMessage: "",
      };
    case "load-failed":
      if (!state.loading && state.fileStatus === "error" && state.loadingMessage === "") {
        return state;
      }
      return {
        ...state,
        loading: false,
        fileStatus: "error",
        loadingMessage: "",
      };
    case "clear-files":
      if (
        state.datasets.length === 0 &&
        state.selection === null &&
        !state.loading &&
        state.fileStatus === "neutral" &&
        state.loadingMessage === ""
      ) {
        return state;
      }
      return {
        ...state,
        datasets: [],
        selection: null,
        loading: false,
        fileStatus: "neutral",
        loadingMessage: "",
      };
    case "select-node":
      if (
        isSameMetricSelection(state.selection, action.selection) &&
        state.renderMeasurementToken === action.renderMeasurementToken
      ) {
        return state;
      }
      return {
        ...state,
        selection: action.selection,
        renderMeasurementToken: action.renderMeasurementToken,
      };
    default:
      return state;
  }
};
