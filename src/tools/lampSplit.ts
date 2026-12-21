import type { Manifold, ManifoldToplevel } from 'manifold-3d';
import { clamp, mul, rotX, translation, type M4 } from '../geom/helpers';
import { sampleAt, type LatheSample } from '../geom/lathe';

// ---------------------------------------------------------------------------
// Shades that close in again (a globe or bell around the bulb). Printed in
// one piece with the ceiling on the bed, the part below the widest point
// would narrow faster than 45° going up. Two ways out:
//
// - 'delen': cut the shade at its widest point. The upper (ceiling) part
//   prints as before; the lower part prints upside down with its rim on the
//   bed, so both halves only widen going up. A collar on the ceiling part
//   slides into the lower part and clicks behind a bead.
// - 'support': one piece in the exact shape; Bambu Studio adds supports.

export type ClosingMode = 'delen' | 'support';

/** Click joint (mm): collar thickness, length, radial play, groove depth, bead height into the groove, overlap into the wall. */
export const JOINT = { T: 1.6, L: 7, clr: 0.15, groove: 0.6, bead: 0.35, ov: 0.4 };

export interface ClosingInfo {
  /** Height of the widest point from the rim (canonical, mm). */
  zw: number;
  /** Rim-side range (canonical, from the rim) where the wall closes in faster than 45°, or null. */
  steep: [number, number] | null;
}

/**
 * Where a shade (radius r(z), rim at z = 0, ceiling at `open`) is widest and
 * whether the part between the rim and the widest point closes in steeper
 * than 45°: printed ceiling-down that part would hang over.
 */
export function closingOf(r: (z: number) => number, open: number, step = 0.5): ClosingInfo {
  const n = Math.max(2, Math.ceil(open / step));
  const zs = Array.from({ length: n + 1 }, (_, k) => (open * k) / n);
  const rs = zs.map(r);
  let best = -Infinity;
  let kw = 0;
  for (let k = 0; k <= n; k++) if (rs[k] > best + 0.05) {
    best = rs[k];
    kw = k;
  }
  let lo = Infinity;
  let hi = -Infinity;
  const win = Math.max(1, Math.round(1 / (open / n)));
  for (let k = 0; k + win <= kw; k++) {
    const slope = (rs[k + win] - rs[k]) / (zs[k + win] - zs[k]);
    if (slope > 1.05) {
      lo = Math.min(lo, zs[k]);
      hi = Math.max(hi, zs[k + win]);
    }
  }
  return { zw: zs[kw], steep: lo <= hi ? [lo, hi] : null };
}

/** Polygon area sign: positive = counter-clockwise. */
function area(pts: [number, number][]) {
  let a = 0;
  for (let k = 0; k < pts.length; k++) {
    const p = pts[k];
    const q = pts[(k + 1) % pts.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

function revolve(M: ManifoldToplevel, pts: [number, number][], segs: number): Manifold {
  const ccw = area(pts) >= 0 ? pts : [...pts].reverse();
  return M.CrossSection.ofPolygons([ccw]).revolve(segs);
}

export interface Joint {
  /** On the ceiling part: a band inside its wall and the collar above the cut (print coordinates). */
  collar: Manifold;
  /** On the lower part: the bead inside its wall that clicks into the collar's groove (print coordinates of the kap). */
  bead: Manifold;
  /** Radius of the collar's outside. */
  rc: number;
}

/**
 * The click joint at the cut `zs` (print coordinates of the whole kap,
 * ceiling on the bed). `s` are its final samples (round envelope: the
 * outer radius at the pattern maximum, the smallest inner radius).
 */
export function jointSolids(M: ManifoldToplevel, s: LatheSample[], zs: number, segs: number): Joint {
  const { T, L, clr, groove, bead, ov } = JOINT;
  const top = s[s.length - 1].z;
  const iAt = (z: number) => sampleAt(s, clamp(z, 0, top), 'i');
  const oAt = (z: number) => sampleAt(s, clamp(z, 0, top), 'o');
  let iMin = Infinity;
  for (let z = zs; z <= zs + L + 1e-9; z += 0.25) iMin = Math.min(iMin, iAt(z));
  const rc = iMin - clr;
  // into the wall, but never through it
  const wallIn = (z: number) => Math.max(iAt(z) + 0.05, Math.min(iAt(z) + ov, oAt(z) - 0.3));
  // band in the ceiling part: from the wall in to the collar, a 45° roof underneath
  const hb = wallIn(zs) - (rc - T);
  const band: [number, number][] = [];
  const nb = Math.max(2, Math.ceil(hb / 0.25));
  for (let k = 0; k <= nb; k++) {
    const z = zs - (hb * k) / nb;
    band.push([wallIn(z), z]);
  }
  const zg = zs + 0.55 * L;
  const collar: [number, number][] = [
    [rc - T, zs],
    [rc - T, zs + L],
    [rc - 0.8, zs + L],
    [rc, zs + L - 0.8],
    [rc, zg + groove],
    [rc - groove, zg],
    [rc, zg - groove],
    [rc, zs],
    ...band,
  ];
  // the bead: a ring on the inside of the lower part's wall, 45° flanks, tip into the groove
  const tip = rc - bead;
  const out = wallIn(zg);
  const hh = out - tip;
  const beadPts: [number, number][] = [
    [tip, zg],
    [out, zg - hh],
    [out, zg + hh],
  ];
  return { collar: revolve(M, collar, segs), bead: revolve(M, beadPts, segs), rc };
}

/**
 * Cut a kap solid (print coordinates, ceiling on the bed) at `zs`: the
 * ceiling part keeps its place, the rim part is turned over onto its rim.
 * `matrix` takes the rim part from its own print coordinates back to the
 * kap's print coordinates.
 */
export function splitSolid(solid: Manifold, zs: number, top: number): { lower: Manifold; upper: Manifold; matrix: M4 } {
  const lower = solid.trimByPlane([0, 0, -1], -zs);
  const upperRaw = solid.trimByPlane([0, 0, 1], zs);
  // own print coordinates: rim (z = top) on the bed
  const upper = upperRaw.rotate([180, 0, 0]).translate([0, 0, top]);
  return { lower, upper, matrix: mul(rotX(180), translation(0, 0, -top)) };
}
