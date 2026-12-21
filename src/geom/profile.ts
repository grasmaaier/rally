/**
 * Hand-drawn profiles for turned (lathed) parts: the half cross-section of a
 * lamp shade or segment as radius against height.
 *
 * A profile is a list of points from the bottom (z = 0, the rim of a shade)
 * to the top (z = 1), normalised to the part: r = 1 is the largest radius
 * (half the diameter D) and z = 1 the height H, so the diameter and height
 * handles (and the printer fit) keep working on a drawn shape.
 *
 * Points without a corner are smooth: a centripetal Catmull-Rom spline runs
 * through them. A corner point breaks the spline: sharp ('k'), chamfered
 * ('a', size = the length cut off each side in mm) or filleted ('f', size =
 * the radius in mm). Clicking points gives sharp corners, so straight lines.
 *
 * Text form (fits in a share link without escaping: only [0-9a-z._-]):
 *   g35_620-0k_1000-450f8_400-1000k
 *   g = smoothing (Gladheid, 0–100, kept for the editor), then per point
 *   r-z in thousandths, optionally followed by k | a<mm> | f<mm>.
 *
 * Pure functions, no WebAssembly: used by the build and by the editor.
 */

export type CornerKind = 'k' | 'a' | 'f';

export interface Corner {
  kind: CornerKind;
  /** Chamfer leg or fillet radius in mm (0 for sharp). */
  size: number;
}

export interface ProfilePoint {
  r: number;
  z: number;
  /** Undefined: a smooth point on the spline. */
  c?: Corner;
}

export interface Profile {
  /** Smoothing used for the freehand sketch (0–100). */
  g: number;
  pts: ProfilePoint[];
}

export type Vec = [number, number];

/** Most points a profile may have (keeps share links short). */
export const MAX_POINTS = 60;

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const round = (v: number, d = 1) => Number(v.toFixed(d));

// ---------------------------------------------------------------------------
// Text form

export function encodeProfile(p: Profile): string {
  const parts = [`g${Math.round(clamp(p.g, 0, 100))}`];
  for (const q of p.pts) {
    let s = `${Math.round(clamp(q.r, 0, 1.5) * 1000)}-${Math.round(clamp(q.z, 0, 1) * 1000)}`;
    if (q.c) s += q.c.kind === 'k' || q.c.size <= 0 ? 'k' : `${q.c.kind}${round(clamp(q.c.size, 0, 200))}`;
    parts.push(s);
  }
  return parts.join('_');
}

/** Parse the text form. Null for an empty string; throws a ProfileError (Dutch) for nonsense. */
export function decodeProfile(text: string): Profile | null {
  const s = text.trim();
  if (!s) return null;
  const tokens = s.split('_').filter(Boolean);
  let g = 40;
  const pts: ProfilePoint[] = [];
  for (const t of tokens) {
    if (/^g\d{1,3}$/.test(t)) {
      g = clamp(Number(t.slice(1)), 0, 100);
      continue;
    }
    const m = /^(\d{1,4})-(\d{1,4})(?:(k)|([af])(\d{1,3}(?:\.\d+)?))?$/.exec(t);
    if (!m) throw new ProfileError('Het eigen profiel is beschadigd (onleesbaar punt). Teken het opnieuw.');
    const c: Corner | undefined = m[3] ? { kind: 'k', size: 0 } : m[4] ? { kind: m[4] as CornerKind, size: Number(m[5]) } : undefined;
    pts.push({ r: Number(m[1]) / 1000, z: Number(m[2]) / 1000, ...(c ? { c } : {}) });
  }
  if (pts.length < 2) throw new ProfileError('Een eigen profiel heeft minstens twee punten nodig.');
  if (pts.length > MAX_POINTS) throw new ProfileError(`Een eigen profiel mag hoogstens ${MAX_POINTS} punten hebben.`);
  return { g, pts };
}

/** A problem with a profile, in Dutch (the build turns it into a UserError). */
export class ProfileError extends Error {}

// ---------------------------------------------------------------------------
// Checks and repairs

/** Do segments ab and cd cross (proper intersection, touching ends excluded)? */
function crosses(a: Vec, b: Vec, c: Vec, d: Vec): boolean {
  const o = (p: Vec, q: Vec, r: Vec) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = o(c, d, a);
  const d2 = o(c, d, b);
  const d3 = o(a, b, c);
  const d4 = o(a, b, d);
  return ((d1 > 1e-12 && d2 < -1e-12) || (d1 < -1e-12 && d2 > 1e-12)) && ((d3 > 1e-12 && d4 < -1e-12) || (d3 < -1e-12 && d4 > 1e-12));
}

/** Index of the first segment that crosses an earlier, non-adjacent one, or -1. */
export function selfIntersection(poly: Vec[]): number {
  for (let j = 2; j < poly.length - 1; j++)
    for (let i = 0; i < j - 1; i++) if (crosses(poly[i], poly[i + 1], poly[j], poly[j + 1])) return j;
  return -1;
}

/**
 * Why a profile cannot be turned, in Dutch, or null when it is fine. A
 * lathe has one radius per height: the points must climb (flat steps are
 * fine), stay off the axis and not cross themselves.
 */
export function profileProblem(pts: ProfilePoint[]): string | null {
  if (pts.length < 2) return 'Een eigen profiel heeft minstens twee punten nodig.';
  if (pts.some((q) => !Number.isFinite(q.r) || !Number.isFinite(q.z))) return 'Het eigen profiel heeft een ongeldig punt.';
  const poly = pts.map((q) => [q.r, q.z] as Vec);
  if (selfIntersection(poly) >= 0) return 'Het eigen profiel snijdt zichzelf. Sleep de punten uit elkaar of teken het opnieuw.';
  for (let k = 1; k < pts.length; k++) {
    if (pts[k].z < pts[k - 1].z - 0.002) return `Het eigen profiel loopt terug omlaag bij punt ${k + 1}: een draaivorm heeft op elke hoogte maar één straal. Sleep het punt hoger of teken van onder naar boven.`;
  }
  if (pts[pts.length - 1].z - pts[0].z < 0.05) return 'Het eigen profiel is te plat: teken het over de hoogte van het onderdeel.';
  if (Math.max(...pts.map((q) => q.r)) < 0.05) return 'Het eigen profiel ligt helemaal op de as.';
  return null;
}

/** Make the heights climb (a stroke that went back down is flattened); reports whether it changed. */
export function climb<T extends { z: number }>(pts: T[]): { pts: T[]; repaired: boolean } {
  let repaired = false;
  const out = pts.map((q) => ({ ...q }));
  for (let k = 1; k < out.length; k++) {
    if (out[k].z < out[k - 1].z) {
      if (out[k - 1].z - out[k].z > 0.004) repaired = true;
      out[k].z = out[k - 1].z;
    }
  }
  return { pts: out, repaired };
}

/** Scale points (mm, z up) into a normalised profile; returns the size it spans. */
export function normalize(pts: { r: number; z: number; c?: Corner }[]): { pts: ProfilePoint[]; R: number; H: number; z0: number } {
  const z0 = Math.min(...pts.map((q) => q.z));
  const z1 = Math.max(...pts.map((q) => q.z));
  const R = Math.max(1e-6, ...pts.map((q) => q.r));
  const H = Math.max(1e-6, z1 - z0);
  return { pts: pts.map((q) => ({ r: clamp(q.r / R, 0, 1), z: (q.z - z0) / H, ...(q.c ? { c: { ...q.c } } : {}) })), R, H, z0 };
}

// ---------------------------------------------------------------------------
// Curve

function dist(a: Vec, b: Vec) {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/** Centripetal Catmull-Rom segment p1 → p2 (p0, p3 neighbours), `n` steps, without the start point. */
function crSpan(p0: Vec, p1: Vec, p2: Vec, p3: Vec, n: number, out: Vec[]) {
  const kt = (a: Vec, b: Vec) => Math.max(1e-6, Math.sqrt(dist(a, b)));
  const t0 = 0;
  const t1 = t0 + kt(p0, p1);
  const t2 = t1 + kt(p1, p2);
  const t3 = t2 + kt(p2, p3);
  for (let s = 1; s <= n; s++) {
    const t = lerp(t1, t2, s / n);
    const L = (a: Vec, b: Vec, ta: number, tb: number): Vec => {
      const w = (t - ta) / (tb - ta);
      return [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w];
    };
    const A1 = L(p0, p1, t0, t1);
    const A2 = L(p1, p2, t1, t2);
    const A3 = L(p2, p3, t2, t3);
    const B1 = L(A1, A2, t0, t2);
    const B2 = L(A2, A3, t1, t3);
    out.push(L(B1, B2, t1, t2));
  }
}

/** Arc length positions along a polyline. */
function arcLengths(poly: Vec[]): number[] {
  const s = [0];
  for (let k = 1; k < poly.length; k++) s.push(s[k - 1] + dist(poly[k - 1], poly[k]));
  return s;
}

/** Point at arc length `t` along a polyline. */
function pointAt(poly: Vec[], s: number[], t: number): Vec {
  if (t <= 0) return poly[0];
  const L = s[s.length - 1];
  if (t >= L) return poly[poly.length - 1];
  let lo = 0;
  let hi = s.length - 1;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (s[m] <= t) lo = m;
    else hi = m;
  }
  const w = (t - s[lo]) / Math.max(1e-12, s[hi] - s[lo]);
  return [lerp(poly[lo][0], poly[hi][0], w), lerp(poly[lo][1], poly[hi][1], w)];
}

/** Resample a polyline at (about) equal arc length. */
export function resample(poly: Vec[], n: number): Vec[] {
  const s = arcLengths(poly);
  const L = s[s.length - 1];
  if (L <= 1e-9) return [poly[0], poly[poly.length - 1]];
  return Array.from({ length: n }, (_, k) => pointAt(poly, s, (L * k) / (n - 1)));
}

/**
 * The curve of a profile in mm (r = u·R, z = t·H): splines through the
 * smooth points, straight lines between corners, then chamfers and fillets.
 * The result climbs in z (tiny spline wiggles are flattened).
 */
export function profileCurve(pts: ProfilePoint[], R: number, H: number, step = 1.2): Vec[] {
  const P: Vec[] = pts.map((q) => [q.r * R, q.z * H]);
  const n = P.length;
  const isBreak = (k: number) => k === 0 || k === n - 1 || !!pts[k].c;
  const out: Vec[] = [P[0]];
  const cornerAt: { idx: number; c: Corner }[] = [];
  let a = 0;
  while (a < n - 1) {
    let b = a + 1;
    while (!isBreak(b)) b++;
    // run a..b: a spline through its points (phantom ends mirrored), or a straight line
    for (let k = a; k < b; k++) {
      const p1 = P[k];
      const p2 = P[k + 1];
      if (b - a === 1) {
        const m = Math.max(1, Math.ceil(dist(p1, p2) / (step * 4)));
        for (let s = 1; s <= m; s++) out.push([lerp(p1[0], p2[0], s / m), lerp(p1[1], p2[1], s / m)]);
        continue;
      }
      const p0: Vec = k > a ? P[k - 1] : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1]];
      const p3: Vec = k + 1 < b ? P[k + 2] : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1]];
      crSpan(p0, p1, p2, p3, Math.max(2, Math.min(60, Math.ceil(dist(p1, p2) / step))), out);
    }
    if (b < n - 1 && pts[b].c && pts[b].c!.kind !== 'k' && pts[b].c!.size > 0) cornerAt.push({ idx: out.length - 1, c: pts[b].c! });
    a = b;
  }
  let poly = out;
  // chamfers and fillets, last first so the indices stay valid
  for (const { idx, c } of cornerAt.reverse()) poly = treatCorner(poly, idx, c);
  // climb: one radius per height
  for (let k = 1; k < poly.length; k++) if (poly[k][1] < poly[k - 1][1]) poly[k] = [poly[k][0], poly[k - 1][1]];
  return poly;
}

/** Replace the corner at `idx` by a chamfer or a fillet (legs measured along the curve). */
function treatCorner(poly: Vec[], idx: number, c: Corner): Vec[] {
  const s = arcLengths(poly);
  const V = poly[idx];
  const before = s[idx];
  const after = s[s.length - 1] - s[idx];
  // direction of the legs near the corner
  const probe = Math.min(2, before / 2, after / 2);
  if (probe <= 1e-6) return poly;
  const A0 = pointAt(poly, s, before - probe);
  const B0 = pointAt(poly, s, before + probe);
  const u: Vec = [(A0[0] - V[0]) / probe, (A0[1] - V[1]) / probe];
  const v: Vec = [(B0[0] - V[0]) / probe, (B0[1] - V[1]) / probe];
  const nu = Math.hypot(u[0], u[1]) || 1;
  const nv = Math.hypot(v[0], v[1]) || 1;
  const cosA = clamp((u[0] * v[0] + u[1] * v[1]) / (nu * nv), -1, 1);
  const alpha = Math.acos(cosA); // interior angle between the legs
  if (alpha > Math.PI - 0.02) return poly; // (almost) straight: nothing to cut
  let leg = c.kind === 'a' ? c.size : c.size / Math.tan(alpha / 2);
  leg = Math.min(leg, 0.48 * before, 0.48 * after);
  if (leg <= 0.01) return poly;
  const A = pointAt(poly, s, before - leg);
  const B = pointAt(poly, s, before + leg);
  const mid: Vec[] = [];
  if (c.kind === 'f') {
    // circular arc tangent to both legs: centre on the bisector
    const bis: Vec = [u[0] / nu + v[0] / nv, u[1] / nu + v[1] / nv];
    const bl = Math.hypot(bis[0], bis[1]) || 1;
    const rho = leg * Math.tan(alpha / 2);
    const dc = rho / Math.sin(alpha / 2);
    const C: Vec = [V[0] + (bis[0] / bl) * dc, V[1] + (bis[1] / bl) * dc];
    const a0 = Math.atan2(A[1] - C[1], A[0] - C[0]);
    const a1 = Math.atan2(B[1] - C[1], B[0] - C[0]);
    let da = a1 - a0;
    while (da > Math.PI) da -= 2 * Math.PI;
    while (da < -Math.PI) da += 2 * Math.PI;
    const ra = dist(A, C);
    const rb = dist(B, C);
    const m = Math.max(4, Math.ceil(Math.abs(da) * Math.max(ra, rb) / 0.8));
    for (let k = 1; k < m; k++) {
      const w = k / m;
      const ang = a0 + da * w;
      const rr = lerp(ra, rb, w);
      mid.push([C[0] + rr * Math.cos(ang), C[1] + rr * Math.sin(ang)]);
    }
  }
  const keepBefore = poly.filter((_, k) => s[k] < before - leg - 1e-9);
  const keepAfter = poly.filter((_, k) => s[k] > before + leg + 1e-9);
  return [...keepBefore, A, ...mid, B, ...keepAfter];
}

/**
 * Radius as a function of height for a profile scaled to R × H (z = 0 at
 * the first point). Cached per text, size and step.
 */
const cache = new Map<string, Vec[]>();
export function profileRadius(text: string | Profile, R: number, H: number): (z: number) => number {
  const prof = typeof text === 'string' ? decodeProfile(text) : text;
  if (!prof) return () => R;
  const key = `${typeof text === 'string' ? text : encodeProfile(text)}|${R.toFixed(3)}|${H.toFixed(3)}`;
  let curve = cache.get(key);
  if (!curve) {
    const bad = profileProblem(prof.pts);
    if (bad) throw new ProfileError(bad);
    const { pts } = normalize(prof.pts.map((q) => ({ ...q })));
    // keep the radii as drawn (normalised to the largest), heights over 0…1
    curve = profileCurve(pts, R, H);
    if (cache.size > 200) cache.clear();
    cache.set(key, curve);
  }
  const c = curve;
  return (z) => {
    if (z <= c[0][1]) return c[0][0];
    if (z >= c[c.length - 1][1]) return c[c.length - 1][0];
    let lo = 0;
    let hi = c.length - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (c[m][1] <= z) lo = m;
      else hi = m;
    }
    const w = (z - c[lo][1]) / Math.max(1e-12, c[hi][1] - c[lo][1]);
    return lerp(c[lo][0], c[hi][0], w);
  };
}

// ---------------------------------------------------------------------------
// Freehand sketch → smooth profile

/**
 * Fit a smooth profile to a freehand stroke (mm). `g` = Gladheid 0–100:
 * 0 follows the stroke closely, 100 is very smooth. The stroke is resampled,
 * smoothed with a Gaussian (ends pinned, mirrored padding so straight ends
 * stay straight) and reduced to a few spline points.
 */
export function smoothStroke(stroke: Vec[], g: number): ProfilePoint[] {
  const clean = stroke.filter((q, k) => k === 0 || dist(q, stroke[k - 1]) > 1e-6);
  if (clean.length < 2) return clean.map(([r, z]) => ({ r, z }));
  const s = arcLengths(clean);
  const L = s[s.length - 1];
  const n = clamp(Math.round(L / 0.5), 24, 400);
  const pts = resample(clean, n);
  const t = clamp(g, 0, 100) / 100;
  const h = L / (n - 1);
  const sigma = (t ** 1.4 * 0.09 * L) / h;
  let sm = pts;
  if (sigma > 0.3) {
    const w = Math.ceil(3 * sigma);
    const kern = Array.from({ length: 2 * w + 1 }, (_, k) => Math.exp(-((k - w) ** 2) / (2 * sigma * sigma)));
    const at = (k: number): Vec => {
      // odd reflection about the ends: keeps the end points and the end directions
      if (k < 0) return [2 * pts[0][0] - pts[-k][0], 2 * pts[0][1] - pts[-k][1]];
      if (k > n - 1) {
        const m = 2 * (n - 1) - k;
        return [2 * pts[n - 1][0] - pts[m][0], 2 * pts[n - 1][1] - pts[m][1]];
      }
      return pts[k];
    };
    sm = pts.map((_, i) => {
      let x = 0;
      let y = 0;
      let ws = 0;
      for (let k = -w; k <= w; k++) {
        const j = clamp(i + k, -(n - 1), 2 * (n - 1));
        const q = at(j);
        x += kern[k + w] * q[0];
        y += kern[k + w] * q[1];
        ws += kern[k + w];
      }
      return [x / ws, y / ws] as Vec;
    });
    sm[0] = pts[0];
    sm[n - 1] = pts[n - 1];
  }
  const K = Math.round(lerp(36, 5, t));
  return resample(sm, Math.min(K, n)).map(([r, z]) => ({ r: Math.max(0, r), z }));
}

/** Total turning (radians) along a polyline: a measure of how wiggly a curve is. */
export function totalTurning(poly: Vec[]): number {
  let sum = 0;
  for (let k = 1; k < poly.length - 1; k++) {
    const a = Math.atan2(poly[k][1] - poly[k - 1][1], poly[k][0] - poly[k - 1][0]);
    const b = Math.atan2(poly[k + 1][1] - poly[k][1], poly[k + 1][0] - poly[k][0]);
    let d = b - a;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    sum += Math.abs(d);
  }
  return sum;
}

/** Largest distance from the points of `a` to the polyline `b` (one-sided Hausdorff). */
export function maxDeviation(a: Vec[], b: Vec[]): number {
  let worst = 0;
  for (const p of a) {
    let best = Infinity;
    for (let k = 0; k < b.length - 1; k++) {
      const [x0, y0] = b[k];
      const [x1, y1] = b[k + 1];
      const dx = x1 - x0;
      const dy = y1 - y0;
      const l2 = dx * dx + dy * dy;
      const w = l2 > 0 ? clamp(((p[0] - x0) * dx + (p[1] - y0) * dy) / l2, 0, 1) : 0;
      best = Math.min(best, Math.hypot(p[0] - (x0 + dx * w), p[1] - (y0 + dy * w)));
    }
    worst = Math.max(worst, best);
  }
  return worst;
}

/** Profile points that follow a radius function (for "draw from the current shape"). */
export function profileFromRadius(r: (z: number) => number, H: number, n = 9, corners = false): ProfilePoint[] {
  const raw = Array.from({ length: n }, (_, k) => {
    const z = (H * k) / (n - 1);
    return { r: Math.max(0, r(z)), z };
  });
  const { pts } = normalize(raw);
  return corners ? pts.map((q, k) => (k === 0 || k === pts.length - 1 ? q : { ...q, c: { kind: 'k' as const, size: 0 } })) : pts;
}

/** Default drawn profiles (normalised): a shade that closes partly around the bulb, and a vase for segments. */
export const DEFAULT_KAP_PROFILE = 'g40_620-0_900-150_1000-420_880-720_520-1000';
export const DEFAULT_SEG_PROFILE = 'g40_700-0_1000-300_820-650_560-1000';
