import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Manifold, ManifoldToplevel } from 'manifold-3d';
import { strFromU8, unzipSync } from 'fflate';
import { initManifold } from '../src/core/manifold';
import { collect, keep } from '../src/core/registry';
import { DEFAULT_PRINTER } from '../src/core/printer';
import { build3MF } from '../src/core/export';
import { arrange, spiralPlates } from '../src/core/layout';
import { estimateGrams } from '../src/core/filaments';
import { defaultsOf, type BuildResult, type Params, type PartResult } from '../src/core/types';
import { VASE, lampTool as tool } from '../src/tools/lamp';
import { buildTool, overhangArea } from './helpers';

// Lamp shades in spiral vase mode (default), as one print with a single-wall
// height range, or plain; and the 3MF / plate layout that goes with them.

let M: ManifoldToplevel;
beforeAll(async () => {
  M = await initManifold();
});
afterEach(() => collect());

const base = defaultsOf(tool.params);
const preset = (name: RegExp) => tool.presets!.find((p) => name.test(p.name))!.values;
const build = (v: Partial<Params>) => buildTool(M, tool, { ...base, ...v } as Params);
const kaps = (res: BuildResult) => res.parts.filter((p) => /^\d+\. Kap/.test(p.name));
const solidOf = (part: PartResult): Manifold => keep(new M.Manifold(new M.Mesh({ numProp: 3, vertProperties: part.mesh.positions, triVerts: part.mesh.indices })));

/** Outer contours and holes of a slice (counter-clockwise = outer). */
function contours(m: Manifold, z: number) {
  let outer = 0;
  let holes = 0;
  const holeR: number[] = [];
  for (const poly of m.slice(z).toPolygons()) {
    let a = 0;
    let r = 0;
    for (let k = 0; k < poly.length; k++) {
      const p = poly[k];
      const q = poly[(k + 1) % poly.length];
      a += p[0] * q[1] - q[0] * p[1];
      r = Math.max(r, Math.hypot(p[0], p[1]));
    }
    if (a > 0) outer++;
    else {
      holes++;
      holeR.push(r);
    }
  }
  return { outer, holes, holeR };
}

/** Every slice above the bottom layers is one outer loop (and its cavity): what spiral vase prints. */
function expectSpiral(part: PartResult, label: string) {
  const sp = part.slicer?.spiral;
  expect(sp, `${label}: spiraalvaas`).toBeTruthy();
  const m = solidOf(part);
  const H = part.size[2];
  const z0 = sp!.bottom * VASE.layer;
  for (const t of [0.02, 0.1, 0.25, 0.4, 0.55, 0.7, 0.85, 0.97]) {
    const z = z0 + 0.3 + t * (H - z0 - 0.6);
    const c = contours(m, z);
    expect(c.outer, `${label} @${z.toFixed(1)}`).toBe(1);
    expect(c.holes, `${label} @${z.toFixed(1)} (alleen de holte)`).toBeLessThanOrEqual(1);
  }
  return m;
}

describe('kap in echte vase mode (standaard)', () => {
  it('is de standaard voor kappen', () => {
    expect(base.kapPrint).toBe('spiraal');
  });

  const cases: [string, Partial<Params>][] = [
    ['koepel (hanglamp)', { lampType: 'pendant', count: 2, s1Shape: 'cilinder', s1D: 46, s1H: 30, s2Shape: 'kap', s2Kap: 'koepel', s2D: 220, s2H: 120, s2Tex: 'glad' }],
    ['plissé', preset(/Totem hanglamp/)],
    ['geribbelde klok', preset(/Geribbelde klok/)],
    ['druppelvorm (bol die dichtloopt)', preset(/Bol kap om de lamp/)],
    ['getekend profiel als druppel', { ...preset(/Getekende kap/), s2Split: 'druppel' }],
    ['geribbelde koker', { ...preset(/Rode kartelkap/), s1Scallop: 0 }],
    ['staande kap (tafellamp)', preset(/Uplight/)],
    ['twee lagen golven', preset(/Moiré golven/)],
    ['draadbuis M10', { lampType: 'pendant', connection: 'm10', count: 2, s1Shape: 'cilinder', s1D: 46, s1H: 30, s2Shape: 'kap', s2Kap: 'klok', s2D: 200, s2H: 130 }],
  ];
  it.each(cases)('%s: één lus per laag boven het vlakke plafond met gat', async (label, v) => {
    const res = await build(v);
    const ks = kaps(res);
    expect(ks.length).toBeGreaterThan(0);
    for (const k of ks) {
      const m = expectSpiral(k, `${label} ${k.name}`);
      // the bottom layers keep the hole for the tube (the slicer slices them normally; grooves on the bed face are fine there)
      const low = contours(m, k.slicer!.spiral!.bottom * VASE.layer - 0.3);
      expect(low.outer).toBe(1);
      expect(low.holes).toBeGreaterThanOrEqual(1);
      expect(Math.min(...low.holeR)).toBeLessThan(15);
      expect(k.estimate).toBe('thin');
      expect(overhangArea(k)).toBeLessThan(25);
    }
    expect(res.tips.some((t) => /Spiraalvaas \(snelst, geen naad\)/.test(t))).toBe(true);
    // no stale "switch spiral vase on yourself, 0 bottom layers" without a plate
    expect(res.tips.some((t) => /plafondschijf als bodemlagen/.test(t))).toBe(false);
  });

  it('het plafond is de bodemlagen: 2 mm = 10 lagen van 0,2 mm', async () => {
    const res = await build(cases[0][1]);
    expect(kaps(res)[0].slicer!.spiral!.bottom).toBe(Math.round(VASE.ceil / VASE.layer));
    expect(kaps(res)[0].slicer!.spiral!.line).toBeLessThanOrEqual(VASE.line);
  });

  it('holle sierdelen: spiraalvaas met 0 bodemlagen', async () => {
    const res = await build(preset(/Totem hanglamp/));
    const shells = res.parts.filter((p) => p.name.endsWith('(hol)'));
    expect(shells.length).toBeGreaterThan(0);
    for (const s of shells) expect(s.slicer?.spiral?.bottom).toBe(0);
  });

  it('elk spiraaldeel op een eigen plaat, gewone delen samen', async () => {
    const res = await build(preset(/Totem hanglamp/));
    const pl = arrange(res.parts, DEFAULT_PRINTER, true);
    const spirals = spiralPlates(res.parts, pl);
    const spiralParts = res.parts.filter((p) => p.slicer?.spiral).reduce((n, p) => n + p.quantity, 0);
    expect(spirals.size).toBe(spiralParts);
    for (const plate of spirals.keys()) expect(pl.filter((q) => q.plate === plate)).toHaveLength(1);
    const normal = new Set(pl.filter((q) => !res.parts[q.part].slicer?.spiral).map((q) => q.plate));
    for (const plate of normal) expect(spirals.has(plate)).toBe(false);
  });

  it('gewicht: de dunne kap telt zijn eigen volume', async () => {
    const res = await build(cases[0][1]);
    const k = kaps(res)[0];
    expect(estimateGrams(k, 1.27)).toBeCloseTo((k.volume * 1.27) / 1000, 6);
  });
});

describe('kap als één wand (één print) en de uitzonderingen', () => {
  it('één print: hoogtebereik boven het plafond, één lus per laag daarin', async () => {
    const res = await build({ ...preset(/Totem hanglamp/), kapPrint: 'eenwand' });
    const k = kaps(res)[0];
    expect(k.slicer?.spiral).toBeUndefined();
    const [r] = k.slicer!.oneWall!;
    expect(r.from).toBeGreaterThanOrEqual(3 - 1e-6);
    expect(r.to).toBeGreaterThan(k.size[2] - 1);
    const m = solidOf(k);
    for (const t of [0.1, 0.5, 0.9]) expect(contours(m, r.from + 0.3 + t * (r.to - r.from - 0.6)).outer).toBe(1);
    expect(res.tips.some((t) => /Eén print, kap als één wand/.test(t))).toBe(true);
  });

  it('in 2 delen: beide delen als één print, het randdeel vanaf het bed', async () => {
    const res = await build({ ...preset(/Bol kap om de lamp/), s2Split: 'delen' });
    const ks = kaps(res);
    expect(ks).toHaveLength(2);
    for (const k of ks) {
      expect(k.slicer?.spiral).toBeUndefined();
      expect(k.slicer?.oneWall?.length).toBe(1);
    }
    // the rim half is an open ring: one wall from the bed up; the click bead near the cut stays normal
    const rim = ks.find((k) => /klikt erop/.test(k.name))!;
    expect(rim.slicer!.oneWall![0].from).toBeLessThan(0.5);
    expect(rim.slicer!.oneWall![0].to).toBeLessThan(rim.size[2] - 3);
    expect(res.warnings.some((w) => /kan niet in spiraalvaas/.test(w))).toBe(true);
  });

  it('geribbelde koker met kartelrand: de losse punten kunnen niet in spiraal, dus één wand', async () => {
    const res = await build(preset(/Rode kartelkap/));
    const k = kaps(res)[0];
    expect(k.slicer?.spiral).toBeUndefined();
    expect(k.slicer?.oneWall?.[0].to).toBeGreaterThan(k.size[2] - 2);
  });

  it('dichte lamp: de draad in de naad blijft gewoon, de rest één wand', async () => {
    const res = await build(preset(/Dichte bol \(/));
    const k = kaps(res)[0];
    expect(k.slicer?.spiral).toBeUndefined();
    const [r] = k.slicer!.oneWall!;
    expect(r.to).toBeLessThan(k.size[2] - 5);
  });

  it('dikke-en-dunne patronen en "Gewone wand": geen slicer-instellingen', async () => {
    for (const v of [preset(/Stippen in een gladde kap/), { ...preset(/Totem hanglamp/), kapPrint: 'gewoon' }]) {
      const res = await build(v);
      for (const k of kaps(res)) expect(k.slicer).toBeUndefined();
    }
  });
});

describe('3MF met vase-instellingen', () => {
  it('schrijft het hoogtebereik voor één wand en het juiste objectnummer', async () => {
    const res = await build({ ...preset(/Totem hanglamp/), kapPrint: 'eenwand' });
    const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const objs = res.parts.map((p) => ({ name: p.name, mesh: p.mesh, transforms: [I], ...(p.slicer?.oneWall ? { oneWall: p.slicer.oneWall } : {}) }));
    const files = unzipSync(build3MF(objs, DEFAULT_PRINTER, 'Lamp'));
    const xml = strFromU8(files['Metadata/layer_config_ranges.xml']);
    const idx = res.parts.findIndex((p) => p.slicer?.oneWall) + 1;
    const r = res.parts[idx - 1].slicer!.oneWall![0];
    expect(xml).toContain(`<object id="${idx}">`);
    expect(xml.match(/<object /g)).toHaveLength(1);
    expect(xml).toMatch(new RegExp(`<range min_z="${r.from.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}" max_z="`));
    for (const [k, v] of [['wall_loops', '1'], ['sparse_infill_density', '0%'], ['top_shell_layers', '0'], ['bottom_shell_layers', '0'], ['outer_wall_line_width', '1'], ['seam_slope_type', 'external']])
      expect(xml).toContain(`<option opt_key="${k}">${v}</option>`);
    expect(strFromU8(files['[Content_Types].xml'])).toContain('Extension="xml"');
  });

  it('zonder één-wand-delen blijft de 3MF zoals hij was', async () => {
    const res = await build(preset(/Totem hanglamp/));
    const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const files = unzipSync(build3MF(res.parts.map((p) => ({ name: p.name, mesh: p.mesh, transforms: [I] })), DEFAULT_PRINTER, 'Lamp'));
    expect(Object.keys(files).sort()).toEqual(['3D/3dmodel.model', '[Content_Types].xml', '_rels/.rels']);
  });
});
