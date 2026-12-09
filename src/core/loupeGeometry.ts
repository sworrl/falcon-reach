// SPDX-License-Identifier: AGPL-3.0-only

export interface RectBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

export interface EllipseBox {
  readonly cx: number;
  readonly cy: number;
  readonly a: number;
  readonly b: number;
}

export interface CircleBox {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
}

export type TangentSegment = readonly [number, number, number, number];

export interface LoupeGeometry {
  readonly width: number;
  readonly height: number;
  readonly ellipse: EllipseBox;
  readonly circle: CircleBox | null;
  readonly lines: readonly TangentSegment[];
  readonly beamPolygon: string | null;
}

/**
 * Solves for the point on ellipse `e` whose tangent line grazes circle `c`
 * at exact distance `c.r` from `(c.cx, c.cy)`, returning `[px, py, qx, qy]`
 * where `(px, py)` lies on the ellipse and `(qx, qy)` is the tangent foot on the circle.
 */
export function solveEllipseCircleTangent(
  e: EllipseBox,
  c: CircleBox,
  upper: boolean,
): TangentSegment | null {
  if (e.a <= 0 || e.b <= 0 || c.r <= 0) return null;

  const evalDistDiff = (t: number): number => {
    const px = e.cx + e.a * Math.cos(t);
    const py = e.cy + e.b * Math.sin(t);
    const dx = -e.a * Math.sin(t);
    const dy = e.b * Math.cos(t);
    return Math.abs(dx * (c.cy - py) - dy * (c.cx - px)) / Math.hypot(dx, dy) - c.r;
  };

  const tangentFoot = (t: number): TangentSegment => {
    const px = e.cx + e.a * Math.cos(t);
    const py = e.cy + e.b * Math.sin(t);
    let dx = -e.a * Math.sin(t);
    let dy = e.b * Math.cos(t);
    const len = Math.hypot(dx, dy) || 1;
    dx /= len;
    dy /= len;
    const proj = (c.cx - px) * dx + (c.cy - py) * dy;
    return [px, py, px + dx * proj, py + dy * proj];
  };

  const lo = upper ? -1.5 : 0.02;
  const hi = upper ? -0.02 : 1.5;
  let prev = evalDistDiff(lo);

  for (let i = 1; i <= 140; i++) {
    const t = lo + ((hi - lo) * i) / 140;
    const cur = evalDistDiff(t);
    if ((prev > 0) !== (cur > 0)) {
      let a1 = lo + ((hi - lo) * (i - 1)) / 140;
      let b1 = t;
      for (let k = 0; k < 36; k++) {
        const mid = (a1 + b1) / 2;
        if ((evalDistDiff(a1) > 0) !== (evalDistDiff(mid) > 0)) {
          b1 = mid;
        } else {
          a1 = mid;
        }
      }
      const seg = tangentFoot((a1 + b1) / 2);
      const qy = seg[3];
      if (upper ? qy <= c.cy + 1 : qy >= c.cy - 1) {
        return seg;
      }
    }
    prev = cur;
  }

  return null;
}

/**
 * Computes the zoom-callout ellipse around the US map, the US target ring on
 * `world.svg` (viewBox `0 0 950 620`), and tangent beam coordinates between them.
 */
export function computeLoupeGeometry(
  containerRect: RectBox,
  usRect: RectBox,
  worldSvgRect: RectBox | null,
): LoupeGeometry {
  const ellipse: EllipseBox = {
    cx: usRect.left - containerRect.left + usRect.width / 2,
    cy: usRect.top - containerRect.top + usRect.height / 2,
    a: Math.max(1, usRect.width / 2 - 1),
    b: Math.max(1, usRect.height / 2 - 1),
  };

  let circle: CircleBox | null = null;
  const lines: TangentSegment[] = [];
  let beamPolygon: string | null = null;

  if (worldSvgRect && worldSvgRect.width > 0) {
    const s = worldSvgRect.width / 950;
    circle = {
      cx: worldSvgRect.left - containerRect.left + 205 * s,
      cy: worldSvgRect.top - containerRect.top + 185 * s,
      r: 95 * s,
    };

    const sideBySide = worldSvgRect.left > usRect.right - 60;
    if (sideBySide) {
      const up = solveEllipseCircleTangent(ellipse, circle, true);
      const lo = solveEllipseCircleTangent(ellipse, circle, false);
      if (up && lo) {
        lines.push(up, lo);
        beamPolygon = `${up[0]},${up[1]} ${up[2]},${up[3]} ${lo[2]},${lo[3]} ${lo[0]},${lo[1]}`;
      }
    }
  }

  return {
    width: containerRect.width,
    height: containerRect.height,
    ellipse,
    circle,
    lines,
    beamPolygon,
  };
}

/**
 * Normalizes `getBoundingClientRect()` coordinates against `offsetWidth`/`offsetHeight`
 * so the loupe SVG stays aligned even when an ancestor applies CSS `transform: scale(...)`.
 */
export function computeScaledLoupeGeometry(
  containerEl: HTMLElement,
  usEl: HTMLElement,
  worldSvgEl: Element | null,
): LoupeGeometry {
  const mr = containerEl.getBoundingClientRect();
  const ur = usEl.getBoundingClientRect();
  const wr = worldSvgEl ? worldSvgEl.getBoundingClientRect() : null;
  const ow = containerEl.offsetWidth;
  const oh = containerEl.offsetHeight;
  const sx = ow > 0 && mr.width > 0 ? mr.width / ow : 1;
  const sy = oh > 0 && mr.height > 0 ? mr.height / oh : 1;
  if (Math.abs(sx - 1) < 0.002 && Math.abs(sy - 1) < 0.002) {
    return computeLoupeGeometry(mr, ur, wr);
  }
  const norm = (r: RectBox): RectBox => ({
    left: r.left / sx,
    top: r.top / sy,
    right: r.right / sx,
    width: r.width / sx,
    height: r.height / sy,
  });
  return computeLoupeGeometry(norm(mr), norm(ur), wr ? norm(wr) : null);
}
