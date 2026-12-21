import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ManifoldToplevel } from 'manifold-3d';
import { initManifold } from '../src/core/manifold';
import { collect, keep } from '../src/core/registry';
import { UserError, defaultsOf, type BuildResult, type Params } from '../src/core/types';
import { decodeParams, encodeParams } from '../src/designer/share';
import { ROUND, latheSolid, latheVolume, leanLimit, printable, printableSplit, sampleRange, slopeOf, type LatheSample } from '../src/geom/lathe';
import {
  DEFAULT_KAP_PROFILE, MAX_POINTS, decodeProfile, encodeProfile, maxDeviation, profileCurve, profileProblem, profileRadius, resample, smoothStroke, totalTurning,
  type Vec,
} from '../src/geom/profile';
import { lampTool as tool } from '../src/tools/lamp';
import { closingOf, jointSolids, splitSolid } from '../src/tools/lampSplit';
import { buildTool, overhangArea } from './helpers';

let M: ManifoldToplevel;
beforeAll(async () => {
  M = await initManifold();
});
afterEach(() => collect());

/** A wobbly freehand stroke around a bulging shade outline (mm, bottom to top). */
function stroke(): Vec[] {
  const out: Vec[] = [];
  for (let k = 0; k <= 300; k++) {
    const t = k / 300;
    const r = 30 + 70 * Math.sin(Math.PI * (0.15 + 0.75 * t)) + 2.2 * Math.sin(97 * t) + 1.3 * Math.sin(211 * t + 1);
    out.push([r, 150 * t]);
  }
  return out;
}

const curveOf = (pts: ReturnType<typeof smoothStroke>) => {
  const z0 = Math.min(...pts.map((q) => q.z));
  const z1 = Math.max(...pts.map((q) => q.z));
  const R = Math.max(...pts.map((q) => q.r));
  const norm = pts.map((q) => ({ r: q.r / R, z: (q.z - z0) / (z1 - z0) }));
  return profileCurve(norm, R, z1 - z0).map(([r, z]) => [r, z + z0] as Vec);
};

describe('freehand smoothing', () => {
  it('more Gladheid gives a calmer curve; little Gladheid stays close to the stroke', () => {
    const s = stroke();
    const turning = [0, 30, 60, 100].map((g) => totalTurning(curveOf(smoothStroke(s, g))));
    // the wiggles go first; at the top end only the bulge itself is left (about a quarter turn either way)
    expect(turning[1]).toBeLessThan(turning[0] / 3);
    expect(turning[2]).toBeLessThan(turning[1]);
    expect(turning[3]).toBeLessThan(turning[2] + 0.05);
    // low smoothing: within a few mm of every point of the stroke
    const clean: Vec[] = s.map(([, z]) => [30 + 70 * Math.sin(Math.PI * (0.15 + 0.75 * (z / 150))), z]);
    expect(maxDeviation(clean, curveOf(smoothStroke(clean, 0)))).toBeLessThan(1);
    expect(maxDeviation(s, curveOf(smoothStroke(s, 0)))).toBeLessThan(maxDeviation(s, curveOf(smoothStroke(s, 100))));
    // high smoothing: few control points, ends kept
    const hi = smoothStroke(s, 100);
    expect(hi.length).toBeLessThanOrEqual(8);
    expect(hi[0].z).toBeCloseTo(s[0][1], 5);
    expect(hi[hi.length - 1].z).toBeCloseTo(s[s.length - 1][1], 5);
  });
});

describe('clicked profiles and corners', () => {
  // straight up at R = 100 to z = 50, then inward at 45° to r = 50 at the top
  const r = (c: string) => profileRadius(`g0_1000-0k_1000-500${c}_500-1000k`, 100, 100);
  it('straight lines between clicked points', () => {
    const k = r('k');
    expect(k(20)).toBeCloseTo(100, 6);
    expect(k(50)).toBeCloseTo(100, 6);
    expect(k(70)).toBeCloseTo(80, 6);
    expect(k(100)).toBeCloseTo(50, 6);
  });
  it('chamfer cuts the corner with a straight line of the given leg', () => {
    const a = r('a10');
    // legs of 10 mm: from (100, 40) to (100 − 10/√2, 50 + 10/√2)
    const zEnd = 50 + 10 / Math.SQRT2;
    expect(a(40)).toBeCloseTo(100, 4);
    expect(a(zEnd)).toBeCloseTo(100 - 10 / Math.SQRT2, 3);
    const mid = (40 + zEnd) / 2;
    expect(a(mid)).toBeCloseTo((100 + 100 - 10 / Math.SQRT2) / 2, 2);
    expect(a(70)).toBeCloseTo(80, 6);
  });
  it('fillet rounds inside the corner, bigger radius cuts deeper', () => {
    const f10 = r('f10');
    const f30 = r('f30');
    expect(f10(50)).toBeLessThan(100);
    expect(f30(50)).toBeLessThan(f10(50));
    // tangent length of a 45° turn: R·tan(22.5°)
    expect(f10(50 - 10 * Math.tan(Math.PI / 8) - 0.2)).toBeCloseTo(100, 3);
    // smooth: no jump in slope across the fillet
    let worst = 0;
    for (let z = 44; z < 58; z += 0.25) worst = Math.max(worst, Math.abs(f10(z + 0.5) - 2 * f10(z + 0.25) + f10(z)));
    expect(worst).toBeLessThan(0.05);
  });
});

describe('profile text', () => {
  it('round-trips points, corners and smoothing', () => {
    const text = 'g35_620-0k_1000-450f8_400-1000k';
    const p = decodeProfile(text)!;
    expect(p.g).toBe(35);
    expect(p.pts).toHaveLength(3);
    expect(p.pts[1].c).toEqual({ kind: 'f', size: 8 });
    expect(encodeProfile(p)).toBe(text);
  });
  it('survives a share link, also with the most points', () => {
    const pts = Array.from({ length: MAX_POINTS }, (_, k) => ({ r: 0.4 + 0.6 * Math.sin((Math.PI * k) / (MAX_POINTS - 1)), z: k / (MAX_POINTS - 1), ...(k % 7 === 3 ? { c: { kind: 'a' as const, size: 12.5 } } : {}) }));
    const text = encodeProfile({ g: 70, pts });
    expect(text).toMatch(/^[A-Za-z0-9_.-]+$/);
    const params = { ...defaultsOf(tool.params), s2Shape: 'kap', s2Kap: 'eigen', s2Prof: text } as Params;
    const back = decodeParams(tool.params, encodeParams(tool.params, params));
    expect(back.s2Prof).toBe(text);
    expect(back.s2Kap).toBe('eigen');
  });
  it('rejects profiles that cross themselves or go back down', () => {
    expect(profileProblem(decodeProfile(DEFAULT_KAP_PROFILE)!.pts)).toBeNull();
    expect(profileProblem(decodeProfile('g0_500-0_1000-600_300-300_900-1000')!.pts)).toMatch(/snijdt zichzelf|terug omlaag/);
    expect(profileProblem(decodeProfile('g0_500-0_900-600_950-550_600-1000')!.pts)).toMatch(/terug omlaag bij punt 3/);
    expect(() => profileRadius('g0_500-0_900-600_950-550_600-1000', 100, 100)).toThrow();
  });
  it('a broken profile in the parameters gives a Dutch UserError', async () => {
    const p = { ...defaultsOf(tool.params), lampType: 'pendant', count: 1, s1Shape: 'kap', s1Kap: 'eigen', s1Prof: 'g0_500-0_900-600_950-550_600-1000' } as Params;
    await expect(buildTool(M, tool, p)).rejects.toBeInstanceOf(UserError);
    await expect(buildTool(M, tool, p)).rejects.toThrow(/Segment 1: .*terug omlaag/);
  });
});

/** Lathe samples of a ball-shaped shell from z = 0 to H (print orientation). */
function ball(H = 160, R = 90, foot = 30, wall = 1.2): LatheSample[] {
  return sampleRange(0, H, 0.25, (z) => {
    const o = foot + (R - foot) * Math.sin((Math.PI * z) / H);
    return { o, i: Infinity, tex: 0, wall };
  });
}

describe('teardrop: cones at the max. overhang, blended in', () => {
  it('never hangs over more than the setting, and is C1 where cone meets curve', () => {
    const s = ball(110);
    const zs = s.map((q) => q.z);
    for (const deg of [45, 55]) {
      const m = slopeOf(deg);
      const raw = s.map((q) => q.o);
      const sharp = leanLimit(raw, zs, m, { both: true });
      const smooth = leanLimit(raw, zs, m, { both: true, blend: 4 });
      for (let k = 1; k < zs.length; k++) expect(Math.abs(smooth[k] - smooth[k - 1]) / (zs[k] - zs[k - 1])).toBeLessThanOrEqual(m + 1e-9);
      // only material removed
      for (let k = 0; k < zs.length; k++) expect(smooth[k]).toBeLessThanOrEqual(raw[k] + 1e-9);
      // largest change of slope between neighbouring samples: a kink without the blend, smooth with it
      const kink = (v: number[]) => {
        let w = 0;
        for (let k = 1; k < v.length - 1; k++) w = Math.max(w, Math.abs((v[k + 1] - v[k]) / (zs[k + 1] - zs[k]) - (v[k] - v[k - 1]) / (zs[k] - zs[k - 1])));
        return w;
      };
      expect(kink(sharp)).toBeGreaterThan(0.15);
      expect(kink(smooth)).toBeLessThan(0.08);
      // the volume stays close to the cut profile (the blend only rounds the corner)
      const vol = (v: number[]) => v.reduce((a, r, k) => a + (k ? Math.PI * r * r * (zs[k] - zs[k - 1]) : 0), 0);
      expect(Math.abs(vol(smooth) - vol(sharp)) / vol(sharp)).toBeLessThan(0.01);
    }
  });

  it('printable thin shell: outer and inner surfaces within 45° both ways', () => {
    const out = printable(ball(), ROUND, 5, 1, { both: true, blend: 4 });
    for (let k = 1; k < out.length; k++) {
      const dz = out[k].z - out[k - 1].z;
      expect(Math.abs(out[k].o - out[k - 1].o)).toBeLessThanOrEqual(dz + 1e-6);
      // a thin wall: no cavity fill
      expect(out[k].o - out[k].i).toBeLessThan(3);
    }
  });
});

describe('closing kap in two halves', () => {
  it('cut at the widest point, halves meet flush and add up to the whole', () => {
    const s = ball();
    const top = s[s.length - 1].z;
    const info = closingOf((z) => s[Math.round(z / 0.25)]?.o ?? s[s.length - 1].o, top, top);
    expect(info.steep).not.toBeNull();
    const zs = info.zw;
    const fin = printableSplit(s, ROUND, 5, zs, 1, { both: true, blend: 4 });
    const solid = keep(latheSolid(M, fin, ROUND));
    const { lower, upper, matrix } = splitSolid(solid, zs, top);
    keep(lower);
    keep(upper);
    expect((lower.volume() + upper.volume()) / solid.volume()).toBeCloseTo(1, 3);
    // each half within 45° in its own print orientation (lower: ceiling down; upper: turned onto its rim)
    for (const [k, half] of [lower, upper].entries()) {
      const mesh = half.getMesh();
      const part = { mesh: { positions: mesh.vertProperties, indices: mesh.triVerts } } as unknown as BuildResult['parts'][number];
      expect(overhangArea(part), `half ${k}`).toBeLessThan(25);
    }
    // the upper half placed back does not overlap the lower one
    const back = keep(upper.transform(matrix as unknown as Parameters<typeof upper.transform>[0]));
    expect(keep(lower.intersect(back)).volume()).toBeLessThan(1);
    // the joint: the collar fits inside the wall, the bead outside the collar
    const j = jointSolids(M, fin, zs, 96);
    keep(j.collar);
    keep(j.bead);
    expect(keep(j.collar.intersect(j.bead)).volume()).toBeLessThan(0.5);
    // the split keeps most of the ball
    expect(latheVolume(fin)).toBeGreaterThan(0.8 * latheVolume(printable(s, ROUND, 5, 1, { free: () => true })));
  });
});

const kapParts = (res: BuildResult) => res.parts.filter((p) => /^\d+\. Kap/.test(p.name));
/** Normal threshold for overhang steeper than `deg` (+3° tessellation slack) from vertical. */
const limitFor = (deg: number) => -Math.sin(((deg + 3) * Math.PI) / 180);

describe('presets with a closing or drawn kap', () => {
  const presets = tool.presets!.filter((p) => /Bol kap|Getekende/.test(p.name));
  it('has the new presets', () => expect(presets.length).toBeGreaterThanOrEqual(3));
  it.each(presets.map((p) => [p.name, p] as const))('%s: every part within the max. overhang (45° and 55°)', async (_, pr) => {
    for (const deg of [45, 55]) {
      const res = await buildTool(M, tool, { ...defaultsOf(tool.params), ...pr.values, maxOverhang: deg } as Params);
      for (const part of res.parts) expect(overhangArea(part, limitFor(deg)), `${part.name} @${deg}°`).toBeLessThan(25);
    }
  }, 120000);

  const bol = tool.presets!.find((p) => /Bol kap/.test(p.name))!;
  const build = (v: Partial<Params>) => buildTool(M, tool, { ...defaultsOf(tool.params), ...bol.values, ...v } as Params);

  it('druppelvorm: one piece, close to the full ball', async () => {
    const drop = await build({ s2Split: 'druppel' });
    const exact = await build({ s2Split: 'support' });
    expect(kapParts(drop)).toHaveLength(1);
    expect(drop.tips?.some((t) => /druppelvorm/.test(t))).toBe(true);
    const v = kapParts(drop)[0].volume / kapParts(exact)[0].volume;
    expect(v).toBeGreaterThan(0.75);
    expect(v).toBeLessThan(1.02);
  }, 60000);

  it('in 2 delen: two kap parts, each support-free', async () => {
    const res = await build({ s2Split: 'delen' });
    const kaps = kapParts(res);
    expect(kaps).toHaveLength(2);
    for (const k of kaps) expect(overhangArea(k)).toBeLessThan(25);
    expect(res.tips?.some((t) => /twee delen/.test(t))).toBe(true);
  }, 60000);

  it('met support: one exact piece, with a warning that says where', async () => {
    const res = await build({ s2Split: 'support' });
    const kaps = kapParts(res);
    expect(kaps).toHaveLength(1);
    expect(overhangArea(kaps[0])).toBeGreaterThan(25);
    expect(res.warnings.some((w) => /support/.test(w) && /mm boven het bed/.test(w))).toBe(true);
  }, 60000);
});

describe('hollow shells use the setting too', () => {
  it('a drawn vase segment stays within 55° when allowed, and gets wider than at 45°', async () => {
    const pr = tool.presets!.find((p) => /Getekende vazen/.test(p.name))!;
    const at = async (deg: number) => {
      const res = await buildTool(M, tool, { ...defaultsOf(tool.params), ...pr.values, maxOverhang: deg } as Params);
      return res.parts.filter((p) => /\(hol\)/.test(p.name));
    };
    const a = await at(45);
    const b = await at(55);
    expect(a.length).toBeGreaterThan(0);
    for (const p of b) expect(overhangArea(p, limitFor(55))).toBeLessThan(25);
    expect(b.reduce((s, p) => s + p.volume, 0)).toBeGreaterThanOrEqual(a.reduce((s, p) => s + p.volume, 0) - 1);
  }, 60000);
});

it('resample keeps the ends', () => {
  const r = resample(
    [
      [0, 0],
      [10, 0],
      [10, 10],
    ],
    5,
  );
  expect(r[0]).toEqual([0, 0]);
  expect(r[4]).toEqual([10, 10]);
});
