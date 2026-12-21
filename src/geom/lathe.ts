import type { Manifold, ManifoldToplevel } from 'manifold-3d';
import { TAU, clamp, fromArrays } from './helpers';

/**
 * Parts turned around the Z axis with a pattern around (lamp segments, shades,
 * bases). A part is a list of samples bottom to top, each with an outer radius
 * (at the pattern maximum) and an inner radius (central bore or cavity). The
 * outer surface is `o(z) · (1 - tex(z) · (1 - sec(th)))`: `tex` fades the
 * pattern in and out (spigots stay round). The inner surface is round.
 */
export interface LatheSample {
  z: number;
  /** Outer radius at the pattern maximum. */
  o: number;
  /** Inner radius; Infinity = a cavity that follows the outer wall at `wall`. */
  i: number;
  /** Weight of the pattern (0 = plain round, 1 = full pattern). */
  tex: number;
  /** Minimal wall thickness between the inner and the outer surface. */
  wall: number;
  /** Patterned shades (see `shade.ts`): the inner wall follows the outer wall on this row. */
  follow?: boolean;
}

export interface LathePattern {
  /** Radial factor around (max 1). */
  fn: (th: number) => number;
  segs: number;
  /** Smallest value of `fn` on the vertex angles. */
  min: number;
}

export const ROUND: LathePattern = { fn: () => 1, segs: 96, min: 1 };

/** Mirror a profile top to bottom (z → top - z), keeping it ascending. */
export function mirrorSamples(s: LatheSample[]): LatheSample[] {
  const top = s[s.length - 1].z;
  const bottom = s[0].z;
  return s.map((q) => ({ ...q, z: top + bottom - q.z })).reverse();
}

/** Radius change per mm between two samples, over a window of about ±1 mm. */
function slopeAt(s: LatheSample[], k: number, win = 1) {
  let a = k;
  let b = k;
  while (a > 0 && s[k].z - s[a].z < win) a--;
  while (b < s.length - 1 && s[b].z - s[k].z < win) b++;
  const dz = s[b].z - s[a].z;
  return dz > 1e-9 ? Math.abs(s[b].o - s[a].o) / dz : 0;
}

export interface PrintableOpts {
  /** Skip the 45° passes (outer lean, cavity roofs) where this is true: a part printed with support. */
  free?: (z: number) => boolean;
  /** Cavity roofs (default true); off to see how much a profile would be filled in. */
  roofs?: boolean;
  /**
   * Also limit how fast the outer wall closes in going up (cut back from
   * above, no cavity fill): a thin shell that prints as one wall (vase mode).
   */
  both?: boolean;
  /** Round the cut-back cones into the shape over about this many mm (C1, see `leanLimit`). */
  blend?: number;
}

/** Max. overhang (degrees from vertical) as a slope: radius change per mm of height. */
export const slopeOf = (deg: number) => Math.tan((clamp(deg, 10, 75) * Math.PI) / 180);

/**
 * Limit a radius profile so it never grows faster than `slope` per mm going
 * up (and with `both`, never shrinks faster either): where it would, a cone
 * at exactly that angle is cut back from the foot (or the opening), the
 * "teardrop" underside of a ball. Only material is removed. With `blend`
 * (mm), every kink the cut made (a cone meeting the shape, or two cones) is
 * rounded over ±2·blend with a quadratic Bézier tangent to both sides, so
 * the cone runs smoothly (C1) into the curve; the shape away from the
 * cones keeps its exact form, and a final pass makes the angle exact. `lim(k, prev)` may give a tighter limit
 * (patterns), `free(k)` skips a sample.
 */
export function leanLimit(
  raw: ArrayLike<number>,
  zs: ArrayLike<number>,
  slope: number,
  opts: { both?: boolean; blend?: number; free?: (k: number) => boolean; lim?: (k: number, from: number, v: number[]) => number } = {},
): number[] {
  const n = raw.length;
  const v = Array.from(raw);
  const free = opts.free ?? (() => false);
  const lim = opts.lim ?? ((k: number, from: number, w: number[]) => w[from] + slope * Math.abs(zs[k] - zs[from]));
  const pass = () => {
    for (let k = 1; k < n; k++) if (!free(k)) v[k] = Math.min(v[k], lim(k, k - 1, v));
    if (opts.both) for (let k = n - 2; k >= 0; k--) if (!free(k)) v[k] = Math.min(v[k], lim(k, k + 1, v));
  };
  pass();
  const sig = opts.blend ?? 0;
  if (sig <= 0 || n < 3) return v;
  // the kinks the cut made (slope drops where a cone meets the shape or another cone)
  const sl = (k: number) => (v[k + 1] - v[k]) / Math.max(1e-9, zs[k + 1] - zs[k]);
  const cutAt = (k: number) => raw[k] - v[k] > 0.02;
  const kinks: { k: number; drop: number }[] = [];
  for (let k = 1; k < n - 2; k++) {
    const drop = sl(k - 1) - sl(k + 1);
    if (drop < 0.1 || !(cutAt(k - 1) || cutAt(k) || cutAt(k + 1) || cutAt(k + 2))) continue;
    const last = kinks[kinks.length - 1];
    if (last && zs[k] - zs[last.k] < 1) {
      if (drop > last.drop) kinks[kinks.length - 1] = { k, drop };
    } else kinks.push({ k, drop });
  }
  const at = (z: number) => {
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (zs[m] <= z) lo = m;
      else hi = m;
    }
    const t = zs[hi] > zs[lo] ? (z - zs[lo]) / (zs[hi] - zs[lo]) : 0;
    return v[lo] + (v[hi] - v[lo]) * t;
  };
  // each kink becomes a quadratic Bézier between two points on the profile, its control point where
  // their tangents meet: C1, and its slope turns steadily from one tangent to the other (within the bound)
  const out = [...v];
  kinks.forEach(({ k }, q) => {
    const zc = zs[k];
    const prev = q > 0 ? zs[kinks[q - 1].k] : -Infinity;
    const next = q < kinks.length - 1 ? zs[kinks[q + 1].k] : Infinity;
    const L = Math.min(2 * sig, (zc - prev) / 2, (next - zc) / 2, zc - zs[0], zs[n - 1] - zc);
    if (L < 0.5) return;
    const z0 = zc - L;
    const z2 = zc + L;
    const h = Math.min(0.5, L / 4);
    const v0 = at(z0);
    const v2 = at(z2);
    const a0 = (v0 - at(z0 - h)) / h;
    const b2 = (at(z2 + h) - v2) / h;
    if (a0 - b2 < 1e-3) return;
    const zm = clamp((v2 - v0 + a0 * z0 - b2 * z2) / (a0 - b2), z0 + 1e-3, z2 - 1e-3);
    const v1 = v0 + a0 * (zm - z0);
    const A = z0 - 2 * zm + z2;
    const B = 2 * (zm - z0);
    for (let j = 0; j < n; j++) {
      const z = zs[j];
      if (z <= z0 || z >= z2) continue;
      const t = Math.abs(A) < 1e-9 ? (z - z0) / B : (-B + Math.sqrt(Math.max(0, B * B - 4 * A * (z0 - z)))) / (2 * A);
      const r = (1 - t) * (1 - t) * v0 + 2 * t * (1 - t) * v1 + t * t * v2;
      out[j] = Math.min(raw[j], r);
    }
  });
  for (let k = 0; k < n; k++) v[k] = out[k];
  pass();
  return v;
}

/**
 * Make a profile (in print orientation, z up from the bed) print without
 * support:
 * - the outer wall never leans out more than `slope` (1 = 45°): faster
 *   growth is cut back to a cone at that angle (spheres get a conical,
 *   teardrop underside, steps a chamfer); with `both` it never closes in
 *   faster either, with `blend` the cones run tangentially into the shape;
 * - a cavity never narrows faster than `slope` going up: its roof becomes a
 *   45° cone (material is only added, so walls never get thinner);
 * - the inner surface keeps `wall` from the pattern's deepest point, and is
 *   never smaller than `minInner` (the bore).
 */
export function printable(input: LatheSample[], pattern: LathePattern, minInner: number, slope = 1, opts: PrintableOpts = {}): LatheSample[] {
  const s = input.map((q) => ({ ...q }));
  const n = s.length;
  const free = opts.free ?? (() => false);
  const f = s.map((q) => 1 - q.tex * (1 - pattern.min));
  // room for the bore and the wall, even in the pattern's valleys
  for (let k = 0; k < n; k++) s[k].o = Math.max(s[k].o, (minInner + s[k].wall + 0.5) / f[k]);
  // outer: limit the lean, at the peaks and in the valleys (the pattern may fade in)
  const o = leanLimit(
    s.map((q) => q.o),
    s.map((q) => q.z),
    slope,
    {
      both: opts.both,
      blend: opts.blend,
      free: (k) => free(s[k].z),
      lim: (k, from, v) => {
        const step = slope * Math.abs(s[k].z - s[from].z);
        return Math.min(v[from] + step, (v[from] * f[from] + step) / f[k]);
      },
    },
  );
  for (let k = 0; k < n; k++) s[k].o = o[k];
  // inner: at least `wall` inside the valleys, measured square to a leaning wall
  for (let k = 0; k < n; k++) {
    const sec = clamp(Math.sqrt(1 + slopeAt(s, k) ** 2), 1, 2);
    s[k].i = Math.min(s[k].i, s[k].o * f[k] - s[k].wall * sec);
  }
  // cavity roofs: never narrower than the layer above allows
  if (opts.roofs !== false)
    for (let k = n - 2; k >= 0; k--) if (!free(s[k].z)) s[k].i = Math.min(s[k].i, s[k + 1].i + slope * (s[k + 1].z - s[k].z));
  for (let k = 0; k < n; k++) s[k].i = Math.max(s[k].i, minInner);
  return s;
}

/** Samples cut at height z (the sample at z is interpolated and ends both halves). */
export function cutSamples(s: LatheSample[], z: number): [LatheSample[], LatheSample[]] {
  const lo = s.filter((q) => q.z < z - 1e-6);
  const hi = s.filter((q) => q.z > z + 1e-6);
  const k = Math.max(0, lo.length - 1);
  const a = s[k];
  const b = s[Math.min(s.length - 1, k + 1)];
  const t = b.z > a.z ? clamp((z - a.z) / (b.z - a.z), 0, 1) : 0;
  const mid: LatheSample = {
    z,
    o: a.o + (b.o - a.o) * t,
    i: Number.isFinite(a.i) && Number.isFinite(b.i) ? a.i + (b.i - a.i) * t : Number.isFinite(a.i) && t < 0.5 ? a.i : Number.isFinite(b.i) && t >= 0.5 ? b.i : Infinity,
    tex: a.tex + (b.tex - a.tex) * t,
    wall: Math.max(a.wall, b.wall),
    follow: !!a.follow && !!b.follow,
  };
  return [[...lo, mid], [{ ...mid }, ...hi]];
}

/**
 * Printable profile of a part that is cut in two at `zs` (print
 * orientation of the lower part): the lower part prints as it is, the upper
 * part upside down (its far end on the bed), so each half only widens
 * going up and needs no support. Returns one ascending list.
 */
export function printableSplit(input: LatheSample[], pattern: LathePattern, minInner: number, zs: number, slope = 1, opts: PrintableOpts = {}): LatheSample[] {
  const halves = (src: LatheSample[]) => {
    const [lo, hi] = cutSamples(src, zs);
    return [printable(lo, pattern, minInner, slope, opts), mirrorSamples(printable(mirrorSamples(hi), pattern, minInner, slope, opts))];
  };
  let [a, b] = halves(input);
  // flush at the cut: the wider half narrows to the other one at 45° (leaning in, so still printable)
  const oJ = Math.min(a[a.length - 1].o, b[0].o);
  if (Math.abs(a[a.length - 1].o - b[0].o) > 0.05) [a, b] = halves(input.map((q) => ({ ...q, o: Math.min(q.o, oJ + slope * Math.abs(q.z - zs)) })));
  // both halves end in the cut: one sample there, the wider outer and the narrower inner
  const joint = { ...a[a.length - 1], o: Math.max(a[a.length - 1].o, b[0].o), i: Math.min(a[a.length - 1].i, b[0].i) };
  return [...a.slice(0, -1), joint, ...b.slice(1)];
}

/**
 * Keep only the samples where the profile bends (within `tol` mm), plus every
 * change of the pattern weight.
 */
export function simplifySamples(s: LatheSample[], tol: number): LatheSample[] {
  const n = s.length;
  if (n <= 2) return s;
  const keep = [0];
  let a = 0;
  for (let i = 2; i < n; i++) {
    let bad = s[i - 1].tex !== s[a].tex || s[i].tex !== s[a].tex;
    for (let j = a + 1; j < i && !bad; j++) {
      const t = (s[j].z - s[a].z) / (s[i].z - s[a].z);
      const o = s[a].o + (s[i].o - s[a].o) * t;
      const r = s[a].i + (s[i].i - s[a].i) * t;
      if (Math.abs(o - s[j].o) > tol || Math.abs(r - s[j].i) > tol) bad = true;
    }
    if (bad) {
      a = i - 1;
      keep.push(a);
    }
  }
  keep.push(n - 1);
  return keep.map((k) => s[k]);
}

/**
 * Zip an outer and an inner ring at the same height into an annulus (both
 * start at angle 0 and run counter-clockwise). `up` = normal points to +Z.
 */
function zipper(idx: number[], outer: number, nA: number, inner: number, nB: number, up: boolean) {
  let i = 0;
  let j = 0;
  while (i < nA || j < nB) {
    const a0 = outer + (i % nA);
    const b0 = inner + (j % nB);
    const nextA = (i + 1) / nA;
    const nextB = (j + 1) / nB;
    if (j >= nB || (i < nA && nextA < nextB)) {
      const a1 = outer + ((i + 1) % nA);
      if (up) idx.push(a0, a1, b0);
      else idx.push(a0, b0, a1);
      i++;
    } else {
      const b1 = inner + ((j + 1) % nB);
      if (up) idx.push(a0, b1, b0);
      else idx.push(a0, b0, b1);
      j++;
    }
  }
}

/** Vertex budget per part: keeps the preview interactive with eight segments. */
const BUDGET = 260000;

/**
 * Closed solid of a (printable) profile: patterned outer wall, round inner
 * wall, flat annuli at the bottom and top. The inner radius must stay below
 * the pattern's valleys (see `printable`).
 */
/** Segments around the inner wall of a lathe solid (parts joined to it can match them). */
export const latheInnerSegs = (samples: LatheSample[]) => Math.round(clamp((TAU * Math.max(...samples.map((q) => q.i))) / 1.6, 32, 256));

export function latheSolid(M: ManifoldToplevel, samples: LatheSample[], pattern: LathePattern): Manifold {
  let tol = 0.02;
  let rings = simplifySamples(samples, tol);
  const nI = latheInnerSegs(samples);
  while (rings.length * (pattern.segs + nI) > BUDGET && tol < 0.5) {
    tol *= 1.6;
    rings = simplifySamples(samples, tol);
  }
  const segs = pattern.segs;
  const pos: number[] = [];
  const fac = Array.from({ length: segs }, (_, j) => pattern.fn((TAU * j) / segs));
  const cs = Array.from({ length: segs }, (_, j) => Math.cos((TAU * j) / segs));
  const sn = Array.from({ length: segs }, (_, j) => Math.sin((TAU * j) / segs));
  for (const q of rings)
    for (let j = 0; j < segs; j++) {
      const r = q.o * (1 - q.tex * (1 - fac[j]));
      pos.push(r * cs[j], r * sn[j], q.z);
    }
  const innerStart = pos.length / 3;
  for (const q of rings)
    for (let j = 0; j < nI; j++) {
      const a = (TAU * j) / nI;
      pos.push(q.i * Math.cos(a), q.i * Math.sin(a), q.z);
    }
  const idx: number[] = [];
  const R = rings.length;
  for (let k = 0; k < R - 1; k++) {
    for (let j = 0; j < segs; j++) {
      const j1 = (j + 1) % segs;
      const a = k * segs + j;
      const b = k * segs + j1;
      const c = (k + 1) * segs + j1;
      const d = (k + 1) * segs + j;
      idx.push(a, b, c, a, c, d);
    }
    for (let j = 0; j < nI; j++) {
      const j1 = (j + 1) % nI;
      const a = innerStart + k * nI + j;
      const b = innerStart + k * nI + j1;
      const c = innerStart + (k + 1) * nI + j1;
      const d = innerStart + (k + 1) * nI + j;
      idx.push(a, c, b, a, d, c);
    }
  }
  zipper(idx, 0, segs, innerStart, nI, false);
  zipper(idx, (R - 1) * segs, segs, innerStart + (R - 1) * nI, nI, true);
  return fromArrays(M, pos, idx);
}

/** Volume between the inner and outer surface (round, at the pattern maximum) in mm³. */
export function latheVolume(s: LatheSample[], from = -Infinity, to = Infinity, which: 'solid' | 'inner' = 'solid') {
  let v = 0;
  for (let k = 0; k < s.length - 1; k++) {
    const z0 = Math.max(from, s[k].z);
    const z1 = Math.min(to, s[k + 1].z);
    if (z1 <= z0) continue;
    const a = which === 'solid' ? s[k].o ** 2 - s[k].i ** 2 : s[k].i ** 2;
    const b = which === 'solid' ? s[k + 1].o ** 2 - s[k + 1].i ** 2 : s[k + 1].i ** 2;
    v += (Math.PI * (a + b) * (z1 - z0)) / 2;
  }
  return v;
}

/** Linear interpolation of a sample field at height z (clamped to the ends). */
export function sampleAt(s: LatheSample[], z: number, key: 'o' | 'i'): number {
  if (z <= s[0].z) return s[0][key];
  for (let k = 0; k < s.length - 1; k++) {
    if (z <= s[k + 1].z) {
      const t = (z - s[k].z) / Math.max(1e-9, s[k + 1].z - s[k].z);
      return s[k][key] + (s[k + 1][key] - s[k][key]) * t;
    }
  }
  return s[s.length - 1][key];
}

/**
 * Samples of a radius function on [z0, z1] (both ends included), about `dz`
 * apart. `fn` returns the outer radius and optionally the inner radius.
 */
export function sampleRange(z0: number, z1: number, dz: number, fn: (z: number) => Omit<LatheSample, 'z'>): LatheSample[] {
  const n = Math.max(2, Math.ceil((z1 - z0) / dz) + 1);
  const out: LatheSample[] = [];
  for (let k = 0; k < n; k++) {
    const z = k === n - 1 ? z1 : z0 + ((z1 - z0) * k) / (n - 1);
    out.push({ z, ...fn(z) });
  }
  return out;
}
