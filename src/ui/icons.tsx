import type { ReactNode } from "react";

// Shared monochrome line icons (stroke = currentColor) so the whole UI speaks
// one visual language alongside the geometric glyphs (▲ ▼ ✕).

/** An open eye — used for visibility toggles. Faded (lower opacity) = hidden. */
export function EyeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M1.5 8C3.5 2.8 12.5 2.8 14.5 8 12.5 13.2 3.5 13.2 1.5 8Z" />
      <circle cx="8" cy="8" r="2.3" />
    </svg>
  );
}

/** Two overlapping sheets: copy to the clipboard. */
export function CopyIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5.5" y="5.5" width="8.5" height="8.5" rx="1.6" />
      <path d="M10.5 5.5V3.6A1.6 1.6 0 0 0 8.9 2H3.6A1.6 1.6 0 0 0 2 3.6v5.3a1.6 1.6 0 0 0 1.6 1.6h1.9" />
    </svg>
  );
}

/** A magnifying glass — the toolbars' "search all tools" button. Drawn rather
 *  than set as a glyph so it carries the same stroke weight as the other line
 *  icons instead of an emoji's colour and metrics. */
export function SearchIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="7" cy="7" r="4.3" />
      <line x1="10.2" y1="10.2" x2="13.5" y2="13.5" />
    </svg>
  );
}

/** Two slanted parallel lines (the ∥ symbol), drawn with a comfortable gap so
 *  they don't read as a single line — used for the sketch Parallel constraint. */
export function ParallelIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <line x1="6" y1="3" x2="3.5" y2="13" />
      <line x1="12.5" y1="3" x2="10" y2="13" />
    </svg>
  );
}

/** A single horizontal line — used for the sketch Horizontal constraint. */
export function HorizontalIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <line x1="3" y1="8" x2="13" y2="8" />
    </svg>
  );
}

/** A single vertical line — used for the sketch Vertical constraint. */
export function VerticalIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <line x1="8" y1="3" x2="8" y2="13" />
    </svg>
  );
}

/** Two nested right angles (an inner L and a slightly larger, parallel outer L)
 *  — an edge and its offset copy. Used for the sketch Offset tool. */
export function OffsetIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {/* inner right angle (corner at bottom-left, opening up/right) */}
      <path d="M6 4.5 L6 10 L11.5 10" />
      {/* outer right angle, offset out & down, edges slightly longer */}
      <path d="M3 2.5 L3 13 L14 13" />
    </svg>
  );
}

/** A dashed diagonal line — used for the sketch Construction-geometry toggle. */
export function ConstructionIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeDasharray="2.4 2.2"
      aria-hidden="true"
    >
      <line x1="3" y1="13" x2="13" y2="3" />
    </svg>
  );
}

/** A no-entry / disabled circle — used for "suppress" (exclude a feature from
 *  regen), which is stronger than hide. Faded = active; solid = suppressed. */
export function SuppressIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="6.2" />
      <line x1="3.6" y1="3.6" x2="12.4" y2="12.4" />
    </svg>
  );
}

/** The electrical ground symbol: a stem down into three bars, each shorter
 *  than the one above. An assembly instance's ground toggle. */
export function GroundIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M8 1.5V7M2.5 7h11M4.75 10h6.5M6.75 13h2.5" />
    </svg>
  );
}

/** A spur gear's outline (8 teeth) around its bore — the Gear tool. Drawn
 *  because the ⚙ glyph is too small at toolbar size for its teeth to read. */
const GEAR_PATH = (() => {
  const n = 8;
  const [tip, root] = [7.3, 5.2];
  const pt = (r: number, a: number) => `${(8 + r * Math.cos(a)).toFixed(2)} ${(8 + r * Math.sin(a)).toFixed(2)}`;
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    const c = (i * 2 * Math.PI) / n - Math.PI / 2;
    const [ht, hr] = [(Math.PI / n) * 0.38, (Math.PI / n) * 0.62];
    parts.push(
      `${i ? "L" : "M"}${pt(root, c - hr)}`,
      `L${pt(tip, c - ht)}`,
      `L${pt(tip, c + ht)}`,
      `L${pt(root, c + hr)}`,
    );
    parts.push(`A${root} ${root} 0 0 1 ${pt(root, c + (2 * Math.PI) / n - hr)}`);
  }
  return parts.join(" ") + "Z";
})();

export function GearIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinejoin="round"
      className="tool-svg-icon"
      aria-hidden="true"
    >
      <path d={GEAR_PATH} />
      <circle cx="8" cy="8" r="2.1" />
    </svg>
  );
}

/** A screw side-on: its head, and a threaded shank to a point — the Screw
 *  tool. */
export function ScrewIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="tool-svg-icon"
      aria-hidden="true"
    >
      <path d="M4 4.6V2.9Q4 1.5 5.4 1.5H10.6Q12 1.5 12 2.9V4.6Z" />
      <path d="M6.2 4.6V12.4L8 14.6 9.8 12.4V4.6" />
      <path d="M6.2 7 9.8 5.9M6.2 9.4 9.8 8.3M6.2 11.8 9.8 10.7" />
    </svg>
  );
}

/** A threaded rod side-on: saw-tooth flanks, the crests running across it on
 *  the slant of the helix — the Thread tool (a thread cut on a round face). */
export function ThreadIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="tool-svg-icon"
      aria-hidden="true"
    >
      <path d="M5.2 1.8V2.6L3.4 4.4 5.2 6.2 3.4 8 5.2 9.8 3.4 11.6 5.2 13.4V14.2" />
      <path d="M10.8 1.8V4.4L12.6 6.2 10.8 8 12.6 9.8 10.8 11.6 12.6 13.4 10.8 14.2" />
      <path d="M5.2 1.8H10.8M5.2 14.2H10.8" />
      <path d="M3.4 4.4 12.6 6.2M3.4 8 12.6 9.8M3.4 11.6 12.6 13.4" />
    </svg>
  );
}

/* ------------------------------------------------------------------ */
/* Part-toolbar tool icons                                             */
/*                                                                     */
/* One stroked 16×16 style with Gear, Screw and Thread above, so the   */
/* toolbar can drop its labels (see OverflowToolbar's dropLabels) and  */
/* still be read from the icons alone. The form and dress-up tools are */
/* drawn in 3D — a turned cylinder, a swept tube, a block with a       */
/* rounded or bevelled edge — so each shows what the tool does.        */
/* ------------------------------------------------------------------ */

function ToolSvg({ size = 14, children }: { size?: number; children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="tool-svg-icon"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

type IconProps = { size?: number };

/** A pencil — Sketch. */
export const SketchIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <path d="M3 13l.9-3.4 7-7 2.5 2.5-7 7zM9.6 3.9l2.5 2.5" />
  </ToolSvg>
);

/** An isometric cube — Body (new solid body). */
export const BodyIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <path d="M8 1.8l5.5 3v6.4L8 14.2 2.5 11.2V4.8zM2.5 4.8L8 7.8l5.5-3M8 7.8v6.4" />
  </ToolSvg>
);

/** A plane seen at an angle — Plane (reference plane). */
export const PlaneIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <path d="M5 3.5h9l-3 9H2z" />
  </ToolSvg>
);

/** A slab with an arrow pulling up out of it — Extrude. */
export const ExtrudeIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <path d="M2.5 10.5h11v3h-11zM8 8.2V1.8M5.6 4.2L8 1.8l2.4 2.4" />
  </ToolSvg>
);

/** A cylinder turning about its axis — Revolve. */
export const RevolveIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <ellipse cx="8" cy="5" rx="3.8" ry="1.4" />
    <path d="M4.2 5v6.6a3.8 1.4 0 0 0 7.6 0V5M2.3 8.6a5.7 1.9 0 0 0 11.4 0M13.7 8.6l-1.1 1.2M13.7 8.6l.8 1.4M8 .6v2.2M8 13.6v1.8" />
  </ToolSvg>
);

/** A curved tube with its profile at each end — Sweep. */
export const SweepIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <ellipse cx="3.5" cy="12.6" rx="1.6" ry="0.9" />
    <ellipse cx="12.4" cy="4.5" rx="0.9" ry="1.6" />
    <path d="M1.9 12.6C1.9 6.4 6 2.9 12.4 2.9M5.1 12.6C5.1 8.2 8 6.1 12.4 6.1" />
  </ToolSvg>
);

/** A wide section blended up to a narrow one — Loft. */
export const LoftIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <ellipse cx="8" cy="12.4" rx="5.4" ry="1.7" />
    <path d="M5.4 3.2h5.2M2.6 12.2L5.4 3.2M13.4 12.2L10.6 3.2" />
  </ToolSvg>
);

/** A block with one edge bevelled off — Chamfer. */
export const ChamferIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <path d="M1.8 14.2V6.4h4.4l4.4 4.4v3.4zM1.8 6.4l3.2-3.2h4.4l4.4 4.4v3.4l-3.2 3.2M6.2 6.4l3.2-3.2M10.6 10.8l3.2-3.2" />
  </ToolSvg>
);

/** A block with one edge rounded — Fillet. */
export const FilletIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <path d="M1.8 14.2V6.4h4.4a4.4 4.4 0 0 1 4.4 4.4v3.4zM1.8 6.4l3.2-3.2h4.4a4.4 4.4 0 0 1 4.4 4.4v3.4l-3.2 3.2M6.2 6.4l3.2-3.2M10.6 10.8l3.2-3.2" />
  </ToolSvg>
);

/** A hollowed box, open at the top — Shell. */
export const ShellIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <path d="M2.5 3v10.5h11V3M4.9 3v8.1h6.2V3" />
  </ToolSvg>
);

/** Two overlapping circles — Boolean. */
export const BooleanIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <circle cx="6" cy="8" r="4.2" />
    <circle cx="10" cy="8" r="4.2" />
  </ToolSvg>
);

/** A four-way move arrow — Transform. */
export const TransformIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <path d="M8 1.8v12.4M1.8 8h12.4M6.2 3.6L8 1.8l1.8 1.8M6.2 12.4L8 14.2l1.8-1.8M3.6 6.2L1.8 8l1.8 1.8M12.4 6.2L14.2 8l-1.8 1.8" />
  </ToolSvg>
);

/** Two triangles reflected across a dashed line — Mirror. */
export const MirrorIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <path d="M8 1.5v13" strokeDasharray="1.6 1.6" />
    <path d="M5.5 3.5L1.5 12.5h4zM10.5 3.5l4 9h-4z" />
  </ToolSvg>
);

/** A grid of repeated squares — Pattern. */
export const PatternIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    {[1.6, 6.65, 11.7].flatMap((x) =>
      [3.2, 10.1].map((y) => <rect key={`${x},${y}`} x={x} y={y} width="2.7" height="2.7" rx=".5" />),
    )}
  </ToolSvg>
);

/** A counterbore seen from above — Hole. */
export const HoleIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <circle cx="8" cy="8" r="5.8" />
    <circle cx="8" cy="8" r="2.6" />
  </ToolSvg>
);

/** A box — Body ▸ Box. */
export const BoxIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <path d="M3 4.5h10v8H3z" />
  </ToolSvg>
);

/** A cylinder — Body ▸ Cylinder. */
export const CylinderIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <ellipse cx="8" cy="4" rx="5" ry="1.8" />
    <path d="M3 4v8M13 4v8M3 12a5 1.8 0 0 0 10 0" />
  </ToolSvg>
);

/** A sphere — Body ▸ Sphere. */
export const SphereIcon = ({ size }: IconProps) => (
  <ToolSvg size={size}>
    <circle cx="8" cy="8" r="5.8" />
    <path d="M2.2 8a5.8 2 0 0 0 11.6 0" />
  </ToolSvg>
);
