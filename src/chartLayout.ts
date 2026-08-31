import type { Layout } from "plotly.js";

export type AxisRangeValue = number | string;

type ChartAxisRange = [AxisRangeValue | undefined, AxisRangeValue | undefined];

type ChartAxisLayout = {
  range?: ChartAxisRange;
  autorange?: boolean;
  rangemode?: "normal" | "tozero" | "nonnegative";
  showspikes?: boolean;
  tickmode?: "auto" | "linear" | "array";
  nticks?: number;
};

export type ChartLayout = {
  xaxis?: ChartAxisLayout;
  yaxis?: ChartAxisLayout;
  hovermode?: "x";
  autosize?: boolean;
  title?: string;
  font?: {
    family?: string;
  };
};

export interface ChartRelayoutPatch {
  xAutorange?: boolean;
  yAutorange?: boolean;
  xRangeStart?: AxisRangeValue;
  xRangeEnd?: AxisRangeValue;
  yRangeStart?: AxisRangeValue;
  yRangeEnd?: AxisRangeValue;
}

type PlotlyRelayoutEvent = {
  "xaxis.autorange"?: boolean;
  "yaxis.autorange"?: boolean;
  "xaxis.range[0]"?: AxisRangeValue;
  "xaxis.range[1]"?: AxisRangeValue;
  "yaxis.range[0]"?: AxisRangeValue;
  "yaxis.range[1]"?: AxisRangeValue;
};

export const createBaseChartLayout = (title: string): ChartLayout =>
  ({
    yaxis: { rangemode: "tozero" },
    xaxis: { showspikes: true, tickmode: "auto", nticks: 20 },
    hovermode: "x",
    autosize: true,
    title: title || "Performance Chart",
    font: {
      family: "var(--cds-global-typography-font-family)",
    },
  }) satisfies Partial<Layout>;

export const mergeChartLayout = (
  previousLayout: ChartLayout | undefined,
  baseLayout: ChartLayout,
): ChartLayout => ({
  ...previousLayout,
  ...baseLayout,
  xaxis: {
    ...baseLayout.xaxis,
    ...previousLayout?.xaxis,
  },
  yaxis: {
    ...baseLayout.yaxis,
    ...previousLayout?.yaxis,
  },
});

export const normalizeRelayoutEvent = (event: PlotlyRelayoutEvent): ChartRelayoutPatch => {
  const patch: ChartRelayoutPatch = {};

  const xAutorange = event["xaxis.autorange"];
  if (xAutorange !== undefined) {
    patch.xAutorange = xAutorange;
  }

  const yAutorange = event["yaxis.autorange"];
  if (yAutorange !== undefined) {
    patch.yAutorange = yAutorange;
  }

  const xRangeStart = event["xaxis.range[0]"];
  if (xRangeStart !== undefined) {
    patch.xRangeStart = xRangeStart;
  }

  const xRangeEnd = event["xaxis.range[1]"];
  if (xRangeEnd !== undefined) {
    patch.xRangeEnd = xRangeEnd;
  }

  const yRangeStart = event["yaxis.range[0]"];
  if (yRangeStart !== undefined) {
    patch.yRangeStart = yRangeStart;
  }

  const yRangeEnd = event["yaxis.range[1]"];
  if (yRangeEnd !== undefined) {
    patch.yRangeEnd = yRangeEnd;
  }

  return patch;
};

export const applyRelayoutToChartLayout = (
  layout: ChartLayout,
  relayout: ChartRelayoutPatch,
): ChartLayout => {
  const nextLayout: ChartLayout = {
    ...layout,
    xaxis: { ...layout.xaxis },
    yaxis: { ...layout.yaxis },
  };

  const setAxisRangeValue = (axisKey: "xaxis" | "yaxis", index: 0 | 1, value: AxisRangeValue) => {
    const axis = nextLayout[axisKey] ?? {};
    const range: ChartAxisRange = axis.range
      ? [axis.range[0], axis.range[1]]
      : [undefined, undefined];
    range[index] = value;
    nextLayout[axisKey] = {
      ...axis,
      range,
      autorange: false,
    };
  };

  if (relayout.xAutorange !== undefined) {
    nextLayout.xaxis = { ...nextLayout.xaxis, autorange: relayout.xAutorange };
    if (relayout.xAutorange) {
      delete nextLayout.xaxis.range;
    }
  }

  if (relayout.yAutorange !== undefined) {
    nextLayout.yaxis = { ...nextLayout.yaxis, autorange: relayout.yAutorange };
    if (relayout.yAutorange) {
      delete nextLayout.yaxis.range;
    }
  }

  if (relayout.xRangeStart !== undefined) {
    setAxisRangeValue("xaxis", 0, relayout.xRangeStart);
  }

  if (relayout.xRangeEnd !== undefined) {
    setAxisRangeValue("xaxis", 1, relayout.xRangeEnd);
  }

  if (relayout.yRangeStart !== undefined) {
    setAxisRangeValue("yaxis", 0, relayout.yRangeStart);
  }

  if (relayout.yRangeEnd !== undefined) {
    setAxisRangeValue("yaxis", 1, relayout.yRangeEnd);
  }

  return nextLayout;
};
