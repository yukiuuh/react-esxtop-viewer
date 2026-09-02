export interface ChartRenderMeasurement {
  readonly token: number;
  readonly onComplete: () => void;
}

export interface ChartRenderCompletionState {
  completedToken?: number;
}

export const completeChartRenderMeasurement = (
  measurement: ChartRenderMeasurement | undefined,
  renderedToken: number | undefined,
  latestToken: number | undefined,
  figureMatches: boolean,
  state: ChartRenderCompletionState,
): boolean => {
  if (
    measurement === undefined ||
    !figureMatches ||
    renderedToken !== measurement.token ||
    latestToken !== measurement.token ||
    state.completedToken === measurement.token
  ) {
    return false;
  }

  state.completedToken = measurement.token;
  measurement.onComplete();
  return true;
};
