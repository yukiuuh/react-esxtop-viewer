import { isSameMetricSelection } from "./metricSelection";
import type { MetricSelection } from "./metricSelection";

export type AppState = {
  selection: MetricSelection | null;
  filterKeyword: string;
  splitPosition: number;
  renderMeasurementToken: number;
};

export type AppAction =
  | { type: "set-filter-keyword"; filterKeyword: string }
  | { type: "set-split-position"; splitPosition: number }
  | { type: "clear-selection" }
  | {
      type: "select-node";
      selection: MetricSelection;
      renderMeasurementToken: number;
    };

export const initialState: AppState = {
  selection: null,
  filterKeyword: "",
  splitPosition: 20,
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
    case "clear-selection":
      return state.selection ? { ...state, selection: null } : state;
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
