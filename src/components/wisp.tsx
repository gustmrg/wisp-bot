import { createElement, useId, useRef, type CSSProperties, type ComponentProps, type ReactNode } from "react";

import { DEFAULT_WISP_APPEARANCE, type WispAppearance } from "../../shared/wisp-appearance";
import { useWispBlink } from "@/hooks/use-wisp-blink";
import { cn } from "@/lib/utils";
import {
  BODY_GEOMETRY,
  NO_TRAIL_OFFSET,
  PLUSH_STRANDS,
  TRAIL_GEOMETRY,
  brighten,
  channels,
  luminance,
  mixColors,
  wispColor,
  wispPalette,
} from "@/lib/wisp-appearance";

type WispSize = "default" | "sm" | "lg" | "xl";

/** What the Wisp is doing, shown by how it moves. */
type WispState = "idle" | "working" | "approval" | "error";

interface WispProps extends ComponentProps<"svg"> {
  appearance?: WispAppearance;
  color?: string;
  name?: string;
  size?: WispSize;
  state?: WispState;
}

/** The size each variant is drawn at, which decides how much detail survives. */
const PIXELS: Readonly<Record<WispSize, number>> = { sm: 24, default: 32, lg: 36, xl: 80 };

/** The body and trail; `extra` widens every edge, which masks use to draw outlines. */
function WispShapes({ appearance, extra }: { appearance: WispAppearance; extra: number }): ReactNode {
  const body = BODY_GEOMETRY[appearance.body];
  const trail = TRAIL_GEOMETRY[appearance.trail];
  return (
    <>
      {createElement(body.element, { ...body.attributes, strokeWidth: body.round + extra })}
      {trail.paths.length ? (
        <g
          className="wisp-trail"
          style={{ transformOrigin: `${trail.origin[0]}px ${trail.origin[1]}px` }}
          strokeWidth={extra}
        >
          {trail.paths.map((d) => (
            <path key={d} d={d} />
          ))}
          {trail.circles.map(({ cx, cy, r }) => (
            <circle key={`${cx} ${cy}`} cx={cx} cy={cy} r={r} />
          ))}
        </g>
      ) : null}
    </>
  );
}

/** An outline of the shapes, `width` wide, as a mask. */
function OutlineMask({ id, appearance, width }: { id: string; appearance: WispAppearance; width: number }) {
  return (
    <mask id={id} maskUnits="userSpaceOnUse" x="-20" y="-20" width="140" height="140">
      <g fill="#fff" stroke="#fff" strokeLinejoin="round">
        <WispShapes appearance={appearance} extra={width * 2} />
      </g>
      <g fill="#000" stroke="#000" strokeLinejoin="round">
        <WispShapes appearance={appearance} extra={0} />
      </g>
    </mask>
  );
}

function WispEyes({
  kind,
  ink,
  scale,
  upright,
}: {
  upright: boolean;
  kind: WispAppearance["eyes"];
  ink: string;
  scale: number;
}): ReactNode {
  const transform = `scale(${scale}) rotate(${upright ? 0 : -8})`;
  const fill = { fill: ink };
  switch (kind) {
    case "oval":
      return (
        <g transform={transform} style={fill}>
          <ellipse cx="-9" rx="4.6" ry="7.6" />
          <ellipse cx="9" rx="4.6" ry="7.6" />
        </g>
      );
    case "dot":
      return (
        <g transform={transform} style={fill}>
          <circle cx="-9" r="5.2" />
          <circle cx="9" r="5.2" />
        </g>
      );
    case "wisp":
      return (
        <g transform={transform} style={fill}>
          <ellipse cx="-10" cy="-3" rx="6" ry="8.5" transform="rotate(14 -10 -3)" />
          <ellipse cx="9" cy="7" rx="7.2" ry="5.2" transform="rotate(-12 9 7)" />
        </g>
      );
    case "slit":
      return (
        <g transform={transform} style={fill}>
          <rect x="-16" y="-2.5" width="12" height="5" rx="2.5" />
          <rect x="4" y="-2.5" width="12" height="5" rx="2.5" />
        </g>
      );
    case "arc":
      return (
        <g transform={transform}>
          <path
            d="M-15 3Q-9.5-6-4 3M4 3Q9.5-6 15 3"
            fill="none"
            style={{ stroke: ink }}
            strokeWidth="4.8"
            strokeLinecap="round"
          />
        </g>
      );
    default:
      return assertNever(kind);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unsupported Wisp appearance: ${String(value)}`);
}

/**
 * The colors a Soft 3D surface takes as it turns from facing away from the light to facing it, as filter tables for
 * red, green, and blue: shaded, then the plain color where it is flat, then the highlight where it faces the light.
 */
function glossTables(color: string): string[] {
  const steps = 24;
  const glint = channels(mixColors(brighten(color), "#ffffff", 0.6));
  return channels(color).map((value, channel) =>
    Array.from({ length: steps + 1 }, (_, step) => {
      const facing = step / steps;
      const lit = Math.min(255, value * (1 + (facing - 0.5) * (facing < 0.5 ? 0.8 : 0.2)));
      const shine = 0.92 * Math.min(1, Math.max(0, (facing - 0.72) / 0.26)) ** 2.2;
      return ((lit + ((glint[channel] ?? lit) - lit) * shine) / 255).toFixed(3);
    }).join(" "),
  );
}

/**
 * The Soft 3D and Plush materials. The blurred silhouette is a height map: subtracting two copies of it, shifted
 * toward and away from a light in the upper left, gives how much each point faces that light. SVG has lighting
 * filters, but they read an 8-bit height map pixel by pixel, which shows as facets at large sizes. Working from the
 * silhouette lights any body, and the moving trail blends in without a seam.
 *
 * Soft 3D turns that into color through a table, with both copies shifted a little further from the light so the
 * highlight falls inside the edge. Plush is matte and multiplies its paint by it: strands drawn over the paint, and
 * past its edge, are cut back to the silhouette, and those crossing it leave a short pile. The cut drops whatever is
 * under 40% opaque, so the light and dark strands have to stay below that where they overlap.
 *
 * The trail sways inside the filter, so a working Wisp runs it every frame: each blur and composite counts.
 */
function DimensionalFinish({
  id,
  color,
  ink,
  plush,
  white,
  rim,
}: {
  id: string;
  color: string;
  ink: string;
  plush: boolean;
  white: boolean;
  /** Draws a thin rim, lighter than the body or, on a white one, darker so it shows on a light background. */
  rim: boolean;
}) {
  const darkEyes = luminance(ink) < 0.5;
  const shape = plush ? "shape" : "SourceAlpha";
  const [near, far] = plush ? [-4, 4] : [0.6, 6];
  const depth = white ? 0.27 : 0.34;
  const edge = white ? "#8e9ac0" : color;
  const [red, green, blue] = channels(edge).map((value) => Math.min(1, (value / 255) * (white ? 1 : 1.35)));
  const [redTable, greenTable, blueTable] = plush ? [] : glossTables(color);
  return (
    <>
      <radialGradient id={`${id}-eye`} cx="38%" cy="20%" r="80%">
        <stop stopColor={darkEyes ? "#404040" : "#fff"} />
        <stop offset=".38" stopColor={darkEyes ? "#1b1b1b" : "#fff"} />
        <stop offset="1" stopColor={darkEyes ? "#121212" : "#d4dbeb"} />
      </radialGradient>
      {plush ? (
        <linearGradient id={`${id}-material`} gradientUnits="userSpaceOnUse" x1="26" y1="36" x2="68" y2="86">
          <stop stopColor={mixColors(color, "#ffffff", 0.05)} />
          <stop offset=".5" stopColor={mixColors(color, "#000000", 0.06)} />
          <stop offset="1" stopColor={mixColors(color, "#000000", 0.11)} />
        </linearGradient>
      ) : null}
      <filter
        id={`${id}-shade`}
        colorInterpolationFilters="sRGB"
        filterUnits="userSpaceOnUse"
        x="-4"
        y="-4"
        width="108"
        height="108"
      >
        {plush ? (
          <>
            <feGaussianBlur stdDeviation=".3" />
            <feColorMatrix values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 4 -1.6" result="shape" />
          </>
        ) : null}
        <feGaussianBlur in={shape} stdDeviation={plush ? 6 : 4.2} result="height" />
        <feOffset in="height" dx={near} dy={near} result="lit" />
        <feOffset in="height" dx={far} dy={far} />
        <feComposite in="lit" operator="arithmetic" k2={plush ? 1 : 0.76} k3={plush ? -1 : -0.76} k4=".5" />
        <feColorMatrix values="0 0 0 1 0  0 0 0 1 0  0 0 0 1 0  0 0 0 0 1" />
        {plush ? (
          <feComposite in2="shape" operator="arithmetic" k1={depth} k3={1 - depth / 2} result="body" />
        ) : (
          <>
            <feComponentTransfer>
              <feFuncR type="table" tableValues={redTable} />
              <feFuncG type="table" tableValues={greenTable} />
              <feFuncB type="table" tableValues={blueTable} />
            </feComponentTransfer>
            <feComposite in2="SourceAlpha" operator="in" result="body" />
          </>
        )}
        {rim ? (
          <>
            <feComposite in={shape} in2="height" operator="arithmetic" k2="3.6" k3="-6" />
            <feColorMatrix
              values={`0 0 0 0 ${red}  0 0 0 0 ${green}  0 0 0 0 ${blue}  0 0 0 ${white ? 0.55 : 0.45} 0`}
            />
            <feComposite in2="body" operator="atop" />
          </>
        ) : null}
      </filter>
    </>
  );
}

function Wisp({
  appearance = DEFAULT_WISP_APPEARANCE,
  color,
  name = "agent",
  size = "default",
  state = "idle",
  className,
  style,
  ...props
}: WispProps) {
  const id = `wisp-${useId().replace(/[^a-zA-Z0-9-]/g, "")}`;
  const eyesRef = useRef<SVGGElement>(null);
  useWispBlink(eyesRef, name);
  const pixels = PIXELS[size];
  const small = pixels < 32;
  const large = pixels >= 48;
  // A thin outline breaks up at small sizes, so it fills in instead.
  const finish = appearance.finish === "line" && pixels < 28 ? "solid" : appearance.finish;
  const palette = wispPalette(wispColor(name, color), appearance.tone);
  const plush = finish === "plush";
  const dimensional = plush || finish === "soft-3d";
  const white = luminance(palette.base) > 0.8;
  const ring = dimensional && white ? null : palette.ring;
  const material = white ? mixColors(palette.base, "#cdd7ff", 0.32) : palette.base;
  const unit = 100 / pixels;
  const ringWidth = Math.max(2.5, 1.2 * unit);
  const lineWidth = Math.max(3, 1.4 * unit);
  const lineColor = `light-dark(${palette.line.light}, ${palette.line.dark})`;
  const [faceX, faceY] = BODY_GEOMETRY[appearance.body].face;
  const strands = large ? PLUSH_STRANDS.fine : PLUSH_STRANDS.coarse;
  const hasTrail = appearance.trail !== "none";

  const ink = finish === "line" ? lineColor : palette.eyes[appearance.eyeInk];
  // Eyes grow a little where they would otherwise be a pixel or two, and while waiting for approval.
  const eyeScale =
    (dimensional && appearance.body === "cloud" ? 0.75 : 1) * (small ? 1.22 : 1) * (state === "approval" ? 1.15 : 1);
  const paint =
    finish === "glow" ? `url(#${id}-glow)` : plush ? `url(#${id}-material)` : dimensional ? material : palette.base;

  return (
    <svg
      data-slot="wisp"
      data-size={size}
      data-state={state}
      viewBox="0 0 100 100"
      className={cn(
        "size-8 shrink-0 overflow-visible select-none data-[size=lg]:size-9 data-[size=sm]:size-6 data-[size=xl]:size-14",
        className,
      )}
      style={style as CSSProperties}
      {...props}
    >
      <defs>
        {dimensional ? (
          <DimensionalFinish id={id} color={material} ink={ink} plush={plush} white={white} rim={large || white} />
        ) : null}
        {finish === "line" ? <OutlineMask id={`${id}-line`} appearance={appearance} width={lineWidth} /> : null}
        {finish !== "line" && ring ? <OutlineMask id={`${id}-ring`} appearance={appearance} width={ringWidth} /> : null}
        {finish === "glow" ? (
          <radialGradient id={`${id}-glow`} gradientUnits="userSpaceOnUse" cx="36" cy="52" r="62">
            <stop offset="0" stopColor={palette.light} />
            <stop offset=".55" stopColor={palette.base} />
            <stop offset="1" stopColor={palette.deep} />
          </radialGradient>
        ) : null}
        {finish === "glow" && large ? (
          <filter id={`${id}-blur`} x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="6" />
          </filter>
        ) : null}
      </defs>
      <g className="wisp-art">
        <g
          transform={
            hasTrail
              ? undefined
              : appearance.body === "cloud"
                ? "translate(50 50) scale(1.25) translate(-48 -62)"
                : NO_TRAIL_OFFSET
          }
        >
          {finish === "line" ? (
            <rect x="-20" y="-20" width="140" height="140" style={{ fill: lineColor }} mask={`url(#${id}-line)`} />
          ) : (
            <>
              {finish === "glow" && large ? (
                <g fill={palette.base} stroke={palette.base} opacity=".45" filter={`url(#${id}-blur)`}>
                  <WispShapes appearance={appearance} extra={0} />
                </g>
              ) : null}
              {ring ? (
                // Only one theme needs it: a near-black body on the dark background, a near-white one on the light.
                <rect x="-20" y="-20" width="140" height="140" style={{ fill: ring }} mask={`url(#${id}-ring)`} />
              ) : null}
              <g
                filter={dimensional ? `url(#${id}-shade)` : undefined}
                fill={paint}
                stroke={paint}
                strokeLinejoin="round"
              >
                <WispShapes appearance={appearance} extra={0} />
                {plush ? (
                  <g fill="none" strokeWidth={strands.width}>
                    <path d={strands.light} stroke={mixColors(material, brighten(material), 0.8)} strokeOpacity=".18" />
                    <path d={strands.dark} stroke={mixColors(material, "#000000", 0.45)} strokeOpacity=".2" />
                  </g>
                ) : null}
              </g>
              {finish === "glow" && large ? (
                <g
                  transform={`translate(${faceX} ${faceY}) scale(.72) translate(${-faceX} ${-faceY})`}
                  fill={palette.light}
                  stroke={palette.light}
                  opacity=".3"
                >
                  <WispShapes appearance={{ ...appearance, trail: "none" }} extra={0} />
                </g>
              ) : null}
            </>
          )}
          <g transform={`translate(${faceX} ${faceY})`}>
            <g className="wisp-look">
              <g ref={eyesRef} className="wisp-blink">
                <WispEyes
                  upright={dimensional}
                  kind={appearance.eyes}
                  ink={dimensional && appearance.eyes !== "arc" ? `url(#${id}-eye)` : ink}
                  scale={eyeScale}
                />
              </g>
            </g>
          </g>
          {!small && appearance.mark === "spark" ? (
            <path
              style={{ fill: finish === "line" ? lineColor : palette.marks.spark }}
              transform={`translate(${hasTrail ? 22 : 78} 22) scale(.9)`}
              d="M0-10L2.6-2.6L10 0L2.6 2.6L0 10L-2.6 2.6L-10 0L-2.6-2.6Z"
            />
          ) : null}
          {!small && appearance.mark === "motes" ? (
            <g style={{ fill: finish === "line" ? lineColor : palette.marks.motes }}>
              <circle cx="16" cy="28" r="3.2" />
              <circle cx="24" cy="20" r="2" />
              <circle cx="92" cy="46" r="3" />
              <circle cx="91" cy="78" r="2.3" />
            </g>
          ) : null}
        </g>
      </g>
    </svg>
  );
}

export { Wisp };
export type { WispProps, WispState };
