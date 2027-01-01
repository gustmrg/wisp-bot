import type { CSSProperties } from "react";

interface ResizablePanelLayout {
  readonly defaultWidth: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  readonly direction: 1 | -1;
  /** The custom property on the panel that sets its width. */
  readonly cssVariable: string;
}

type DetailsLayoutStyle = CSSProperties & {
  "--details-width": string;
  "--details-min-width": string;
};

const DETAILS_LAYOUT = {
  resize: {
    defaultWidth: 400,
    minWidth: 280,
    maxWidth: 480,
    direction: -1,
    cssVariable: "--details-width",
  },
} as const satisfies {
  readonly resize: ResizablePanelLayout;
};

function detailsLayoutStyle(width: number): DetailsLayoutStyle {
  return {
    "--details-width": `${width}px`,
    "--details-min-width": `${DETAILS_LAYOUT.resize.minWidth}px`,
  };
}

export { DETAILS_LAYOUT, detailsLayoutStyle };
export type { ResizablePanelLayout };
