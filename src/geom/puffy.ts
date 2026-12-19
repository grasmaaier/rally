import type { Manifold, ManifoldToplevel, Vec2, Vec3 } from 'manifold-3d';

/*
 * Puffy ("balloon", "puffer jacket") solids over a 2D outline.
 *
 * The height comes from the solution u of the Poisson equation ∇²u = −1 inside
 * the outline with u = 0 on it (the "inflation" of sketch-based modelling): for
 * a stroke of half-width w, u = (w² − x²)/2, so s = √(2u) traces an exact
 * circle across the stroke. u is smooth everywhere inside, so where strokes
 * cross or join (the apex and crossbar of an A, the middle of an X) the puffs
 * blend into one balloon-like surface without ridges, and thin strokes
 * automatically puff less than wide areas.
 *
 * The solid is the level set { u(x, y) > Φ(z) }, where Φ inverts the height
 * profile z = F(s): a flat back on the bed, a rounded edge with a vertical
 * tangent at the outline (never an undercut) and a soft plateau at the chosen
 * thickness. Quilted seams (puffer jacket) press the puff in along parallel
 * lines, so every channel bulges as its own pillow; the seam floor follows the
 * overall shape and never cuts through.
 */

/** Height profile: z = F(s) for s = √(2u) (mm). */
export interface PuffProfile {
  /** plateau height above the base (mm) */
  T: number;
  /** slope: 1 = circular cross-section of a stroke, less = flatter */
  k: number;
  /** plateau sharpness (higher = flatter top) */
  p: number;
}

/** Height above the base for s = √(2u). */
export function heightOf(pr: PuffProfile, s: number): number {
  if (!(s > 0)) return 0;
  const x = (pr.k * s) / pr.T;
  return (pr.T * x) / Math.pow(1 + Math.pow(x, pr.p), 1 / pr.p);
}

const FAR_UP = 1e9;

/** The u needed to reach height z above the base (inverse of heightOf). */
export function uFor(pr: PuffProfile, z: number): number {
  if (z <= 0) return 0;
  const y = z / pr.T;
  if (y >= 1) return FAR_UP;
  const x = y / Math.pow(1 - Math.pow(y, pr.p), 1 / pr.p);
  const s = (pr.T * x) / pr.k;
  return (s * s) / 2;
}

export const heightOfU = (pr: PuffProfile, u: number) => (u > 0 ? heightOf(pr, Math.sqrt(2 * u)) : 0);

/** Parallel seam lines: q = x·nx + y·ny − offset; a seam is centred on every multiple of `spacing`. */
export interface SeamFamily {
  nx: number;
  ny: number;
  offset: number;
  spacing: number;
}

export interface SeamSpec {
  families: SeamFamily[];
  /** width of the pressed seam (mm) */
  width: number;
  /** how far the seam floor lies below the unseamed puff (mm) */
  depth: number;
  /** the seam floor keeps at least this share of the unseamed height (0..1) */
  floor: number;
}

/** Values on a regular 2D grid with a smooth (Catmull-Rom) sampler; NaN = far outside. */
export class Grid2 {
  constructor(
    readonly ox: number,
    readonly oy: number,
    readonly h: number,
    readonly nx: number,
    readonly ny: number,
    readonly v: Float64Array,
  ) {}

  sample(x: number, y: number): number {
    const fx = (x - this.ox) / this.h;
    const fy = (y - this.oy) / this.h;
    const i = Math.floor(fx);
    const j = Math.floor(fy);
    const { nx, ny, v } = this;
    if (i < 1 || j < 1 || i > nx - 3 || j > ny - 3) return -1;
    const tx = fx - i;
    const ty = fy - j;
    const tx2 = tx * tx, tx3 = tx2 * tx;
    const ty2 = ty * ty, ty3 = ty2 * ty;
    const ax0 = (-tx3 + 2 * tx2 - tx) / 2, ax1 = (3 * tx3 - 5 * tx2 + 2) / 2, ax2 = (-3 * tx3 + 4 * tx2 + tx) / 2, ax3 = (tx3 - tx2) / 2;
    const ay0 = (-ty3 + 2 * ty2 - ty) / 2, ay1 = (3 * ty3 - 5 * ty2 + 2) / 2, ay2 = (-3 * ty3 + 4 * ty2 + ty) / 2, ay3 = (ty3 - ty2) / 2;
    let o = (j - 1) * nx + i - 1;
    let r = 0;
    for (let b = 0; b < 4; b++, o += nx) {
      const row = ax0 * v[o] + ax1 * v[o + 1] + ax2 * v[o + 2] + ax3 * v[o + 3];
      r += (b === 0 ? ay0 : b === 1 ? ay1 : b === 2 ? ay2 : ay3) * row;
    }
    if (r === r) return r;
    // near the far-outside region: bilinear on the cell, else plainly outside
    const c = j * nx + i;
    const bl = (v[c] * (1 - tx) + v[c + 1] * tx) * (1 - ty) + (v[c + nx] * (1 - tx) + v[c + nx + 1] * tx) * ty;
    return bl === bl ? bl : -this.h;
  }
}

interface Crossings {
  /** sorted crossing coordinates per grid line */
  lines: Float64Array[];
}

/** Crossings of the outline with every horizontal (axis 0) or vertical (axis 1) grid line. */
function crossings(polys: Vec2[][], axis: 0 | 1, o: number, h: number, n: number): Crossings {
  const lists: number[][] = Array.from({ length: n }, () => []);
  const a = axis === 0 ? 1 : 0; // coordinate that selects the grid line
  const b = axis === 0 ? 0 : 1; // coordinate along the line
  for (const poly of polys)
    for (let k = 0; k < poly.length; k++) {
      const p = poly[k];
      const q = poly[(k + 1) % poly.length];
      const pa = p[a], qa = q[a];
      if (pa === qa) continue;
      const lo = Math.min(pa, qa);
      const hi = Math.max(pa, qa);
      // half-open [lo, hi) so a vertex on a grid line counts once
      const j0 = Math.max(0, Math.ceil((lo - o) / h));
      const j1 = Math.min(n - 1, Math.ceil((hi - o) / h) - 1);
      for (let j = j0; j <= j1; j++) {
        const t = o + j * h;
        if (t < lo || t >= hi) continue;
        lists[j].push(p[b] + ((t - pa) / (qa - pa)) * (q[b] - p[b]));
      }
    }
  return { lines: lists.map((l) => Float64Array.from(l).sort()) };
}

/** First crossing in (t, t + h] on a sorted list (as a fraction of h), or Infinity. */
function nextCrossing(list: Float64Array, t: number, h: number, dir: 1 | -1): number {
  // binary search for the first value > t (dir 1) or the last value < t (dir −1)
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (list[m] <= t) lo = m + 1;
    else hi = m;
  }
  if (dir === 1) {
    if (lo < list.length && list[lo] - t <= h) return (list[lo] - t) / h;
    return Infinity;
  }
  let k = lo - 1;
  while (k >= 0 && list[k] >= t) k--;
  if (k >= 0 && t - list[k] <= h) return (t - list[k]) / h;
  return Infinity;
}

export interface FieldBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function boxOf(polys: Vec2[][]): FieldBox {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const poly of polys)
    for (const [x, y] of poly) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  return { minX, minY, maxX, maxY };
}

/**
 * Solve ∇²u = −1 inside the outline with u = 0
 * on the boundary. Shortley–Weller differences put the boundary at its exact
 * place between grid nodes; successive over-relaxation, started from the
 * solution on a coarser grid. Outside the domain, a band of nodes gets a
 * linear continuation of u (for smooth sampling across the outline).
 */
export function solvePuff(polys: Vec2[][], box: FieldBox, h: number): Grid2 {
  const pad = 5;
  const nx = Math.ceil((box.maxX - box.minX) / h) + 2 * pad + 1;
  const ny = Math.ceil((box.maxY - box.minY) / h) + 2 * pad + 1;
  const ox = box.minX - pad * h;
  const oy = box.minY - pad * h;
  // a coarse solution first when the grid is large (cuts the iterations a lot)
  let coarse: Grid2 | undefined;
  if (nx * ny > 6000 && Math.min(nx, ny) > 24) coarse = solvePuff(polys, box, h * 2);
  return solveOn(polys, ox, oy, h, nx, ny, coarse);
}

function solveOn(polys: Vec2[][], ox: number, oy: number, h: number, nx: number, ny: number, coarse: Grid2 | undefined): Grid2 {
  const N = nx * ny;
  const rows = crossings(polys, 0, oy, h, ny).lines;
  const cols = crossings(polys, 1, ox, h, nx).lines;

  // inside the outline (parity along each row)
  const inOutline = new Uint8Array(N);
  for (let j = 0; j < ny; j++) {
    const list = rows[j];
    let c = 0;
    for (let i = 0; i < nx; i++) {
      const x = ox + i * h;
      while (c < list.length && list[c] < x) c++;
      if (c % 2 === 1) inOutline[j * nx + i] = 1;
    }
  }

  // exact distance to the outline for nodes near it (segments bucketed)
  const band = 3.2 * h;
  const cell = band;
  const bx = Math.ceil((nx * h) / cell) + 1;
  const by = Math.ceil((ny * h) / cell) + 1;
  const buckets: number[][] = Array.from({ length: bx * by }, () => []);
  const segs: number[] = [];
  for (const poly of polys)
    for (let k = 0; k < poly.length; k++) {
      const p = poly[k];
      const q = poly[(k + 1) % poly.length];
      const s = segs.length / 4;
      segs.push(p[0], p[1], q[0], q[1]);
      const i0 = Math.max(0, Math.floor((Math.min(p[0], q[0]) - ox) / cell));
      const i1 = Math.min(bx - 1, Math.floor((Math.max(p[0], q[0]) - ox) / cell));
      const j0 = Math.max(0, Math.floor((Math.min(p[1], q[1]) - oy) / cell));
      const j1 = Math.min(by - 1, Math.floor((Math.max(p[1], q[1]) - oy) / cell));
      for (let jj = j0; jj <= j1; jj++) for (let ii = i0; ii <= i1; ii++) buckets[jj * bx + ii].push(s);
    }
  const phi = new Float64Array(N); // signed distance to the outline (> 0 inside), ±Infinity when far
  for (let j = 0; j < ny; j++) {
    const y = oy + j * h;
    const cj = Math.floor((y - oy) / cell);
    for (let i = 0; i < nx; i++) {
      const x = ox + i * h;
      const ci = Math.floor((x - ox) / cell);
      let d2 = band * band;
      for (let jj = Math.max(0, cj - 1); jj <= Math.min(by - 1, cj + 1); jj++)
        for (let ii = Math.max(0, ci - 1); ii <= Math.min(bx - 1, ci + 1); ii++)
          for (const s of buckets[jj * bx + ii]) {
            const ax = segs[s * 4], ay = segs[s * 4 + 1];
            const ex = segs[s * 4 + 2] - ax, ey = segs[s * 4 + 3] - ay;
            const l2 = ex * ex + ey * ey;
            let t = l2 > 0 ? ((x - ax) * ex + (y - ay) * ey) / l2 : 0;
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            const dx = x - ax - t * ex, dy = y - ay - t * ey;
            const dd = dx * dx + dy * dy;
            if (dd < d2) d2 = dd;
          }
      const d = d2 < band * band ? Math.sqrt(d2) : Infinity;
      const k = j * nx + i;
      phi[k] = inOutline[k] ? d : -d;
    }
  }
  const inside = inOutline;

  // Shortley–Weller stencil per inside node
  const idx: number[] = [];
  for (let k = 0; k < N; k++) if (inside[k]) idx.push(k);
  const M = idx.length;
  const nb = new Int32Array(M * 4).fill(-1);
  const cf = new Float64Array(M * 4);
  const diag = new Float64Array(M);
  const dirs: [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (let m = 0; m < M; m++) {
    const k = idx[m];
    const i = k % nx;
    const j = (k - i) / nx;
    const x = ox + i * h;
    const y = oy + j * h;
    const lam = [1, 1, 1, 1];
    const open = [false, false, false, false];
    for (let d = 0; d < 4; d++) {
      const [dx, dy] = dirs[d];
      // outline crossing along the grid line
      const l = dy === 0 ? nextCrossing(rows[j], x, h, dx as 1 | -1) : nextCrossing(cols[i], y, h, dy as 1 | -1);
      const kn = k + dx + dy * nx;
      if (l === Infinity && inside[kn]) open[d] = true;
      else lam[d] = Math.max(0.04, Math.min(1, l === Infinity ? 1 : l));
    }
    const hE = lam[0] * h, hW = lam[1] * h, hN = lam[2] * h, hS = lam[3] * h;
    const cx = 2 / (hE + hW);
    const cy = 2 / (hN + hS);
    const c = [cx / hE, cx / hW, cy / hN, cy / hS];
    diag[m] = c[0] + c[1] + c[2] + c[3];
    for (let d = 0; d < 4; d++) {
      if (!open[d]) continue;
      cf[m * 4 + d] = c[d];
      nb[m * 4 + d] = k + dirs[d][0] + dirs[d][1] * nx;
    }
  }

  // solve (SOR, from the coarse solution when there is one)
  const u = new Float64Array(N);
  if (coarse)
    for (const k of idx) {
      const i = k % nx;
      const j = (k - i) / nx;
      u[k] = Math.max(0, coarse.sample(ox + i * h, oy + j * h));
    }
  const omega = coarse ? 1.7 : 1.85;
  let umax = 0;
  for (let it = 0; it < 4000; it++) {
    let change = 0;
    umax = 0;
    for (let m = 0; m < M; m++) {
      const b = m * 4;
      let s = 1;
      for (let d = 0; d < 4; d++) {
        const n = nb[b + d];
        if (n >= 0) s += cf[b + d] * u[n];
      }
      const k = idx[m];
      const nu = s / diag[m];
      const du = omega * (nu - u[k]);
      u[k] += du;
      if (Math.abs(du) > change) change = Math.abs(du);
      if (u[k] > umax) umax = u[k];
    }
    if (change < 1e-6 * Math.max(umax, h * h) + 1e-12) break;
  }

  // continuation outside: u ≈ G·φ near the boundary (G = local slope of u)
  const out = new Float64Array(N).fill(NaN);
  const G = new Float64Array(N).fill(NaN);
  let gSum = 0;
  let gN = 0;
  for (const k of idx) {
    out[k] = u[k];
    const f = phi[k];
    if (f > 0.4 * h && f < Infinity) {
      G[k] = u[k] / f;
      gSum += G[k];
      gN++;
    }
  }
  const gAvg = gN ? gSum / gN : h;
  const R = 3;
  for (let j = 0; j < ny; j++)
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (inside[k] || !(phi[k] > -Infinity)) continue;
      let ws = 0;
      let gs = 0;
      for (let jj = Math.max(0, j - R); jj <= Math.min(ny - 1, j + R); jj++)
        for (let ii = Math.max(0, i - R); ii <= Math.min(nx - 1, i + R); ii++) {
          const g = G[jj * nx + ii];
          if (!(g === g)) continue;
          const w = 1 / ((ii - i) ** 2 + (jj - j) ** 2 + 0.5);
          ws += w;
          gs += w * g;
        }
      out[k] = (ws > 0 ? gs / ws : gAvg) * phi[k];
    }
  return new Grid2(ox, oy, h, nx, ny, out);
}

/** Polynomial smooth maximum (blend width k). */
function smax(a: number, b: number, k: number) {
  const t = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.max(a, b) + (t * t * k) / 4;
}

/**
 * Pillow factor across a quilted channel: 0 on the seam line, rising steeply
 * to 1 in the middle of the channel. The bottom of the seam is rounded with a
 * radius of about half the seam width (no crease for the mesher to alias).
 */
function pillow(fams: SeamFamily[], halfW: number, x: number, y: number) {
  let f = 1;
  for (const fam of fams) {
    const q = x * fam.nx + y * fam.ny - fam.offset;
    const t = Math.abs(q - fam.spacing * Math.round(q / fam.spacing));
    const c = fam.spacing / 2;
    const soft = Math.sqrt(t * t + halfW * halfW) - halfW;
    const r = 1 - Math.min(1, soft / (c - halfW * 0.6));
    f *= 1 - Math.pow(r, 2.2);
  }
  return f;
}

/**
 * The puffer-jacket field: the puff pressed in along the seams, `depth` below
 * the unseamed surface (never lower than `floor` of it, so a seam never cuts
 * through), rising like a circle to full height in the middle of each channel.
 * Built in heights, stored as u (Φ is monotone).
 */
export function seamedField(full: Grid2, pr: PuffProfile, s: SeamSpec): Grid2 {
  const { nx, ny } = full;
  const v = new Float64Array(full.v.length).fill(NaN);
  const ratio = new Float64Array(v.length).fill(NaN);
  const halfW = s.width / 2;
  for (let k = 0; k < v.length; k++) {
    const uf = full.v[k];
    if (!(uf > 0)) continue;
    const i = k % nx;
    const j = (k - i) / nx;
    const H = heightOfU(pr, uf);
    const f = pillow(s.families, halfW, full.ox + i * full.h, full.oy + j * full.h);
    v[k] = uFor(pr, Math.min(H, smax(s.floor * H, H - s.depth * (1 - f), 0.6 * Math.min(s.depth, H))));
    ratio[k] = v[k] / uf;
  }
  // outside: the continuation of u scaled like the nearest inside nodes (no kink at the outline)
  for (let k = 0; k < v.length; k++) {
    const uf = full.v[k];
    if (uf > 0 || !(uf === uf)) continue;
    const i = k % nx;
    const j = (k - i) / nx;
    let ws = 0;
    let rs = 0;
    for (let jj = Math.max(0, j - 2); jj <= Math.min(ny - 1, j + 2); jj++)
      for (let ii = Math.max(0, i - 2); ii <= Math.min(nx - 1, i + 2); ii++) {
        const r = ratio[jj * nx + ii];
        if (!(r === r)) continue;
        const w = 1 / ((ii - i) ** 2 + (jj - j) ** 2);
        ws += w;
        rs += w * r;
      }
    v[k] = uf * (ws > 0 ? rs / ws : s.floor * s.floor);
  }
  return new Grid2(full.ox, full.oy, full.h, full.nx, full.ny, v);
}

export interface PuffMeshOptions {
  profile: PuffProfile;
  /** height of the base of the puff (top of a backing plate plus the straight foot) */
  z0: number;
  /** level-set edge length */
  edge: number;
}

/** Highest value of a field (u). */
export function fieldMax(g: Grid2): number {
  let m = 0;
  for (const x of g.v) if (x > m) m = x;
  return m;
}

/** The puffed solid of a field: flat back at z = 0, straight up to z0, then the puff. */
export function puffSolid(M: ManifoldToplevel, field: Grid2, box: FieldBox, o: PuffMeshOptions): Manifold {
  const { profile: pr, z0, edge } = o;
  const top = z0 + heightOfU(pr, fieldMax(field));
  const m = edge * 1.5;
  const f = (p: Vec3) => {
    const u = field.sample(p[0], p[1]);
    const z = p[2] - z0;
    return z > 0 ? u - uFor(pr, z) : u;
  };
  const solid = M.Manifold.levelSet(
    f,
    { min: [box.minX - m, box.minY - m, -edge], max: [box.maxX + m, box.maxY + m, top + edge] },
    edge,
    0,
    edge * 0.02,
  );
  const trimmed = solid.trimByPlane([0, 0, 1], 0);
  // drop crumbs: specks the mesher leaves at needle-sharp corners or hairline bits
  const pieces = trimmed.decompose();
  if (pieces.length < 2) return trimmed;
  const keepers = pieces.filter((x) => x.volume() >= CRUMB);
  return keepers.length === pieces.length ? trimmed : keepers.length ? M.Manifold.compose(keepers) : trimmed;
}

/** Loose pieces smaller than this (mm³) are mesher specks, not letters (an i-dot is far bigger). */
const CRUMB = 0.5;
