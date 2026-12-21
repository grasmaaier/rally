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

export type ClosingMode = 'druppel' | 'delen' | 'support';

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
export function closingOf(r: (z: number) => number, open: number, H = open, step = 0.5, m = 1): ClosingInfo {
  const n = Math.max(2, Math.ceil(H / step));
  const zs = Array.from({ length: n + 1 }, (_, k) => (H * k) / n);
  const rs = zs.map(r);
  const kOpen = zs.findIndex((z) => z >= open - 1e-9);
  const last = kOpen < 0 ? n : kOpen;
  // how wide each half can get at a cut without support: growing at most 45° from its bed
  const up = [...rs];
  for (let k = 1; k <= n; k++) up[k] = Math.min(up[k], up[k - 1] + m * (zs[k] - zs[k - 1]));
  const down = [...rs];
  for (let k = n - 1; k >= 0; k--) down[k] = Math.min(down[k], down[k + 1] + m * (zs[k + 1] - zs[k]));
  const best = Math.max(...rs.slice(0, last + 1));
  // cut where the wall is (nearly) widest and both halves reach furthest; the middle of a flat stretch
  let kw = 0;
  let score = -Infinity;
  const near: number[] = [];
  for (let k = 0; k <= last; k++) if (rs[k] >= best - 1) near.push(k);
  const mid = near.length ? (zs[near[0]] + zs[near[near.length - 1]]) / 2 : 0;
  for (const k of near) {
    const v = Math.min(rs[k], up[k], down[k]) - 1e-3 * Math.abs(zs[k] - mid);
    if (v > score) {
      score = v;
      kw = k;
    }
  }
  let lo = Infinity;
  let hi = -Infinity;
  const win = Math.max(1, Math.round(1 / (H / n)));
  for (let k = 0; k + win <= kw; k++) {
    const slope = (rs[k + win] - rs[k]) / (zs[k + win] - zs[k]);
    if (slope > 1.05 * m) {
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
  const band: [number, number][] = [];
  let z = zs;
  while (true) {
    const w = wallIn(z);
    const roof = rc - T + (zs - z);
    if (roof >= w || z <= 0) {
      band.push([Math.max(roof, rc - T + 0.2), z]);
      break;
    }
    band.push([w, z]);
    z -= 0.25;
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
