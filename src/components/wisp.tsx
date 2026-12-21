import { createElement, useId, useRef, type CSSProperties, type ComponentProps, type ReactNode } from "react";

import { DEFAULT_WISP_APPEARANCE, type WispAppearance } from "../../shared/wisp-appearance";
import { useWispBlink } from "@/hooks/use-wisp-blink";
import { cn } from "@/lib/utils";
import {
  BODY_GEOMETRY,
  NO_TRAIL_OFFSET,
  TRAIL_GEOMETRY,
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

/** A glint on each eye, where the light from above meets it. */
const EYE_SHINE: Partial<Record<WispAppearance["eyes"], ReadonlyArray<readonly [number, number, number]>>> = {
  oval: [
    [-10.6, -3.8, 1.7],
    [7.4, -3.8, 1.7],
  ],
  dot: [
    [-10.6, -1.8, 1.5],
    [7.4, -1.8, 1.5],
  ],
  wisp: [
    [-11.8, -7, 1.8],
    [7, 4.8, 1.5],
  ],
};

function WispEyes({
  kind,
  ink,
  scale,
  upright,
  shine,
}: {
  upright: boolean;
  kind: WispAppearance["eyes"];
  ink: string;
  scale: number;
  shine: boolean;
}): ReactNode {
  const glints = shine ? EYE_SHINE[kind] : undefined;
  return (
    <>
      <WispEyeShapes kind={kind} ink={ink} scale={scale} upright={upright} />
      {glints ? (
        <g transform={`scale(${scale})`} fill="#fff" opacity=".9">
          {glints.map(([cx, cy, r]) => (
            <circle key={cx} cx={cx} cy={cy} r={r} />
          ))}
        </g>
      ) : null}
    </>
  );
}

function WispEyeShapes({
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
 * A soft, lit-from-above material for the Soft 3D and Plush finishes. It shades the combined silhouette, so the
 * moving trail blends into the body without a seam. Light comes from above and keeps the body's color: only the
 * crown lightens, and the underside deepens toward the same hue instead of washing out or turning gray. Occlusion
 * gathers along the lower edges and a faint sheen along the upper ones, so the trail looks as round as the body.
 *
 * Plush overlays fine fibers on that shading and, where the Wisp is big enough to show it, softens the edge into
 * fur: a band of faint hairs straddles the silhouette, densest on the edge and fading both ways, in the averaged
 * color of the surface beside it. Averaging keeps the fur free of blotches, and the band keeps it off the face.
 */
function DimensionalFinish({
  id,
  color,
  ink,
  plush,
  fuzz,
}: {
  id: string;
  color: string;
  ink: string;
  plush: boolean;
  /** How far plush fibers reach past the edge, in view box units; 0 keeps the edge smooth. */
  fuzz: number;
}) {
  const white = luminance(color) > 0.8;
  const dark = luminance(color) < 0.04;
  const base = white ? mixColors(color, "#cdd7ff", 0.32) : color;
  const crown = mixColors(base, "#ffffff", white || dark || plush ? 0.3 : 0.42);
  const underside = white ? "#d9dff1" : mixColors(base, "#000000", dark ? 0.3 : 0.24);
  const occlusion = white ? "#8e9ac0" : mixColors(base, "#000000", dark ? 0.6 : 0.55);
  const darkEyes = luminance(ink) < 0.5;
  return (
    <>
      <radialGradient
        id={`${id}-material`}
        gradientUnits="userSpaceOnUse"
        cx="40"
        cy="40"
        r="64"
        gradientTransform="translate(40 40) scale(1.1 .95) translate(-40 -40)"
      >
        <stop stopColor={crown} />
        <stop offset=".3" stopColor={mixColors(base, "#ffffff", white ? 0.12 : 0.14)} />
        <stop offset=".62" stopColor={base} />
        <stop offset="1" stopColor={underside} />
      </radialGradient>
      <radialGradient id={`${id}-eye`} cx="40%" cy="30%" r="75%">
        <stop stopColor={darkEyes ? "#3d3d3d" : "#fff"} />
        <stop offset=".45" stopColor={darkEyes ? "#141414" : "#fff"} />
        <stop offset="1" stopColor={darkEyes ? "#050505" : "#d4dbeb"} />
      </radialGradient>
      <filter id={`${id}-shade`} colorInterpolationFilters="sRGB" x="-40%" y="-40%" width="180%" height="180%">
        <feGaussianBlur in="SourceAlpha" stdDeviation="5" />
        <feOffset dx="-1.5" dy="-5" />
        <feComposite in="SourceAlpha" operator="out" result="underside" />
        <feFlood floodColor={occlusion} floodOpacity={white ? 0.32 : plush ? 0.55 : 0.45} />
        <feComposite in2="underside" operator="in" />
        <feComposite in2="SourceGraphic" operator="over" result="occluded" />
        <feGaussianBlur in="SourceAlpha" stdDeviation="3" />
        <feOffset dx="1" dy="3.5" />
        <feComposite in="SourceAlpha" operator="out" result="crown" />
        <feFlood floodColor="#fff" floodOpacity={plush ? 0.16 : 0.3} />
        <feComposite in2="crown" operator="in" />
        <feComposite in2="occluded" operator="over" result="lit" />
        {white ? (
          <>
            <feGaussianBlur in="SourceAlpha" stdDeviation="1.6" result="edge" />
            <feFlood floodColor="#273359" floodOpacity=".28" />
            <feComposite in2="edge" operator="in" />
            <feComposite in="lit" operator="over" result="lit" />
          </>
        ) : null}
        {plush ? (
          <>
            <feTurbulence type="fractalNoise" baseFrequency="1.2" numOctaves="2" seed="7" result="strands" />
            <feColorMatrix
              in="strands"
              type="matrix"
              values="0 .8 0 0 .1  0 .8 0 0 .1  0 .8 0 0 .1  0 0 0 0 1"
              result="fibers"
            />
            <feComposite in="fibers" in2="SourceAlpha" operator="in" />
            <feBlend in2="lit" mode="soft-light" result="felted" />
            {fuzz > 0 ? (
              <>
                <feGaussianBlur in="SourceAlpha" stdDeviation=".9" />
                <feComposite in="felted" operator="in" result="body" />
                <feTurbulence type="fractalNoise" baseFrequency=".45" numOctaves="2" seed="3" result="tufts" />
                <feTurbulence type="fractalNoise" baseFrequency="2.6" numOctaves="1" seed="11" result="hair" />
                <feColorMatrix
                  in="hair"
                  type="matrix"
                  values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  3 0 0 0 -1"
                  result="hairs"
                />
                <feGaussianBlur in="SourceAlpha" stdDeviation={fuzz * 0.45} />
                <feDisplacementMap
                  in2="tufts"
                  scale={fuzz * 0.6}
                  xChannelSelector="R"
                  yChannelSelector="G"
                  result="spread"
                />
                <feComposite in="spread" in2="spread" operator="arithmetic" k1="-4" k2="4" result="band" />
                <feComposite in="band" in2="hairs" operator="arithmetic" k1="1.3" />
                <feGaussianBlur stdDeviation=".3" result="mask" />
                <feGaussianBlur in="felted" stdDeviation={fuzz * 0.6} />
                <feColorMatrix type="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 0 1" />
                <feComposite in2="mask" operator="in" result="fringe" />
                <feMerge>
                  <feMergeNode in="body" />
                  <feMergeNode in="fringe" />
                </feMerge>
              </>
            ) : null}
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
  const dimensional = finish === "soft-3d" || finish === "plush";
  const ring = dimensional && luminance(palette.base) > 0.8 ? null : palette.ring;
  const unit = 100 / pixels;
  const ringWidth = Math.max(2.5, 1.2 * unit);
  const fuzz = finish === "plush" && !small ? (large ? 5 : 3.5) : 0;
  const lineWidth = Math.max(3, 1.4 * unit);
  const lineColor = `light-dark(${palette.line.light}, ${palette.line.dark})`;
  const [faceX, faceY] = BODY_GEOMETRY[appearance.body].face;
  const hasTrail = appearance.trail !== "none";

  const ink = finish === "line" ? lineColor : palette.eyes[appearance.eyeInk];
  // Eyes grow a little where they would otherwise be a pixel or two, and while waiting for approval.
  const eyeScale =
    (dimensional && appearance.body === "cloud" ? 0.75 : 1) * (small ? 1.22 : 1) * (state === "approval" ? 1.15 : 1);
  const paint = finish === "glow" ? `url(#${id}-glow)` : dimensional ? `url(#${id}-material)` : palette.base;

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
          <DimensionalFinish id={id} color={palette.base} ink={ink} plush={finish === "plush"} fuzz={fuzz} />
        ) : null}
        {finish === "line" ? <OutlineMask id={`${id}-line`} appearance={appearance} width={lineWidth} /> : null}
        {finish !== "line" && ring && !fuzz ? (
          <OutlineMask id={`${id}-ring`} appearance={appearance} width={ringWidth} />
        ) : null}
        {ring && fuzz ? (
          <filter id={`${id}-ring-soft`} x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation={ringWidth} />
          </filter>
        ) : null}
        {finish === "soft-3d" && appearance.body === "cloud" && large ? (
          <filter id={`${id}-reflection`} x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="1.2" />
          </filter>
        ) : null}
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
              {ring && fuzz ? (
                // Fur has no edge for a crisp ring to follow, so the ring becomes a soft glow behind it.
                <g style={{ fill: ring, stroke: ring }} strokeLinejoin="round" filter={`url(#${id}-ring-soft)`}>
                  <WispShapes appearance={appearance} extra={ringWidth * 2} />
                </g>
              ) : ring ? (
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
              </g>
              {finish === "soft-3d" && appearance.body === "cloud" && large ? (
                <path
                  d="M20 50C24 44 30 48 32 39Q34 33 37 34C34 37 35 45 29 46Z"
                  fill="#fff"
                  opacity=".9"
                  filter={`url(#${id}-reflection)`}
                />
              ) : null}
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
                  shine={dimensional && !small && luminance(ink) < 0.5}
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
