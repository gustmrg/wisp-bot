import { describe, expect, it } from "vitest";

import { DETAILS_LAYOUT, detailsLayoutStyle } from "@/lib/layout";

describe("panel layout", () => {
  it("exposes the details panel dimensions as CSS custom properties", () => {
    expect(detailsLayoutStyle(360)).toEqual({
      "--details-width": "360px",
      "--details-min-width": "280px",
    });
    expect(DETAILS_LAYOUT.resize).toEqual({
      defaultWidth: 400,
      minWidth: 280,
      maxWidth: 480,
      direction: -1,
      cssVariable: "--details-width",
    });
  });
});
