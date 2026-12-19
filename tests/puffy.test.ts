import { beforeAll, describe, expect, it } from 'vitest';
import type { Manifold, ManifoldToplevel, Vec2 } from 'manifold-3d';
import { initManifold } from '../src/core/manifold';
import { DEFAULT_PRINTER, PRINTERS, fitsOn } from '../src/core/printer';
import { collect, keep } from '../src/core/registry';
import { defaultsOf, type BuildOutput, type Params } from '../src/core/types';
import { boxOf, heightOf, heightOfU, solvePuff, uFor } from '../src/geom/puffy';
import { sizeForHeight, textPolygons } from '../src/geom/text';
import { puffyTool as tool } from '../src/tools/puffy';
import { buildTool, overhangArea, testAssets } from './helpers';

let M: ManifoldToplevel;
beforeAll(async () => {
  M = await initManifold();
});

const params = (v: Partial<Params>) => ({ ...defaultsOf(tool.params), quality: 'draft', ...v }) as Params;

/** Build without the engine (keeps the manifolds), then free everything. */
async function raw<T>(p: Params, fn: (out: BuildOutput) => T): Promise<T> {
  await testAssets.ensure(tool.assets!(p));
  try {
    return fn(tool.build(p, { M, printer: DEFAULT_PRINTER, assets: testAssets }));
  } finally {
    collect();
  }
}

/** Area of the outline of `text` (each character on its own, overlaps resolved). */
async function textArea(text: string, font: string, capH: number) {
  await testAssets.ensure([{ kind: 'font', key: font }]);
  const f = testAssets.font(font);
  const size = sizeForHeight(f, capH, 'H');
  let a = 0;
  for (const ch of Array.from(text.replace(/[\s|]/g, ''))) {
    const polys = textPolygons(f, ch, size);
    if (polys.length) a += keep(new M.CrossSection(polys, 'NonZero')).area();
  }
  collect();
  return a;
}

const zMin = (m: Manifold) => m.boundingBox().min[2];
const zMax = (m: Manifold) => m.boundingBox().max[2];

describe('puffy: het profiel', () => {
  it('Φ keert de hoogte precies om, met een plateau op de dikte', () => {
    const pr = { T: 10, k: 1, p: 3 };
    for (const z of [0.1, 1, 4, 8, 9.9]) expect(heightOfU(pr, uFor(pr, z))).toBeCloseTo(z, 6);
    expect(heightOf(pr, 1e6)).toBeLessThanOrEqual(10 + 1e-9);
    expect(heightOf(pr, 1e6)).toBeGreaterThan(9.99);
    // a strip of half-width w gives a circle across the stroke (k = 1, far from the plateau)
    const flat = { T: 1000, k: 1, p: 3 };
    const w = 5;
    for (const x of [0, 2, 4, 4.9]) expect(heightOf(flat, Math.sqrt(w * w - x * x))).toBeCloseTo(Math.sqrt(w * w - x * x), 2);
  });

  it('de Poisson-oplossing klopt met de exacte waarde voor een strook en een schijf', () => {
    const strip: Vec2[][] = [[[-6, -40], [6, -40], [6, 40], [-6, 40]]];
    const g = solvePuff(strip, boxOf(strip), 0.37);
    for (const x of [0, 2, 4.5, 5.8]) expect(g.sample(x, 0)).toBeCloseTo((36 - x * x) / 2, 1);
    expect(g.sample(6.5, 0)).toBeLessThan(0);
    const disk: Vec2[][] = [Array.from({ length: 96 }, (_, i): Vec2 => [10 * Math.cos((i / 96) * 2 * Math.PI), 10 * Math.sin((i / 96) * 2 * Math.PI)])];
    const d = solvePuff(disk, boxOf(disk), 0.3);
    for (const r of [0, 4, 8, 9.7]) expect(d.sample(r * 0.6, r * 0.8)).toBeCloseTo((100 - r * r) / 4, 0);
  });
});

describe('puffy namen', () => {
  it.each((tool.presets ?? []).map((p) => [p.name, p.values] as const))('%s: geldig, plat op het bed, past en print zonder support', async (_n, values) => {
    const res = await buildTool(M, tool, params(values));
    expect(res.parts.length).toBeGreaterThan(0);
    for (const part of res.parts) {
      expect(part.volume, part.name).toBeGreaterThan(0);
      expect(fitsOn(DEFAULT_PRINTER, part.size), part.name).toBe(true);
      // magnet pockets keep a tiny flat ceiling at most
      expect(overhangArea(part), part.name).toBeLessThan(1.5);
    }
  });

  const TEXTS: [string, string][] = [
    ['A', 'bundled:montserrat'],
    ['AX K8%&', 'bundled:montserrat'],
    ['Één café', 'bundled:fredoka'],
    ['Lieve|Noor', 'bundled:bungee'],
    ['Mila', 'bundled:pacifico'],
    ['Wow', 'bundled:cinzel'],
  ];
  it.each(TEXTS)('"%s" (%s): elke letter één schone, gesloten vorm met een vlakke achterkant', async (text, font) => {
    const capH = 30;
    const expected = await textArea(text, font, capH);
    await raw(params({ text, font, letterH: capH }), (out) => {
      let base = 0;
      for (const part of out.parts) {
        const s = part.solid;
        expect(s.status(), part.name).toBe('NoError');
        expect(zMin(s), part.name).toBeCloseTo(0, 6);
        // flat back: the footprint is the bottom slice (nothing overhangs the base)
        const bottom = s.slice(0.02).area();
        expect(bottom, part.name).toBeCloseTo(s.project().area(), -1);
        base += bottom;
        // no stray crumbs
        for (const piece of s.decompose()) expect(piece.volume(), part.name).toBeGreaterThan(0.5);
      }
      // the base is the letter outline (within the level-set resolution)
      expect(Math.abs(base - expected) / expected).toBeLessThan(0.04);
      // separate letters never touch
      for (let i = 0; i < out.parts.length; i++)
        for (let j = i + 1; j < out.parts.length; j++)
          expect(out.parts[i].solid.intersect(out.parts[j].solid).volume(), `${out.parts[i].name} × ${out.parts[j].name}`).toBeLessThan(1e-6);
    });
  });

  it('heeft het juiste aantal gaten: A 1, B 2, O 1, X 0', async () => {
    await raw(params({ text: 'ABOX', font: 'bundled:montserrat', letterH: 30 }), (out) => {
      expect(out.parts.map((p) => p.solid.genus())).toEqual([1, 2, 1, 0]);
    });
  });

  it('kruisingen (A, X, K) zijn één glad oppervlak zonder richel', async () => {
    await raw(params({ text: 'X', font: 'bundled:montserrat', letterH: 60, fluff: 70 }), (out) => {
      const s = out.parts[0].solid;
      expect(s.decompose().length).toBe(1);
      // the crossing puffs a little higher than the arms (one balloon), never lower
      const top = zMax(s);
      const b = s.boundingBox();
      const cx = (b.min[0] + b.max[0]) / 2;
      const cy = (b.min[1] + b.max[1]) / 2;
      const mid = s.intersect(M.Manifold.cube([4, 4, 100]).translate([cx - 2, cy - 2, -1]));
      expect(zMax(mid)).toBeCloseTo(top, 0);
      // smooth: along a line through the middle the height has no kinks (second differences small)
      const hs: number[] = [];
      for (let x = -6; x <= 6; x += 1) {
        const col = s.intersect(M.Manifold.cube([0.3, 0.3, 100]).translate([cx + x - 0.15, cy - 0.15, -1]));
        hs.push(col.isEmpty() ? 0 : zMax(col));
      }
      for (let i = 1; i < hs.length - 1; i++) expect(Math.abs(hs[i - 1] - 2 * hs[i] + hs[i + 1])).toBeLessThan(0.6);
    });
  });

  it('de dikte begrenst brede delen; dunne puffen minder', async () => {
    const thick = 8;
    const h = await raw(params({ text: 'O', font: 'bundled:bungee', letterH: 150, thick, foot: 0.6, fluff: 80 }), (out) => zMax(out.parts[0].solid));
    expect(h).toBeLessThanOrEqual(thick + 0.05);
    expect(h).toBeGreaterThan(thick * 0.85);
    // the same letter small: thin strokes stay below the thickness
    const small = await raw(params({ text: 'O', font: 'bundled:bungee', letterH: 20, thick, fluff: 80 }), (out) => zMax(out.parts[0].solid));
    expect(small).toBeLessThan(h);
  });

  it('meer fluffiness = voller (volume en hoogte stijgen)', async () => {
    const vols: number[] = [];
    const tops: number[] = [];
    for (const fluff of [0, 30, 60, 100])
      await raw(params({ text: 'B', font: 'bundled:fredoka', letterH: 40, fluff }), (out) => {
        vols.push(out.parts[0].solid.volume());
        tops.push(zMax(out.parts[0].solid));
      });
    for (let i = 1; i < vols.length; i++) {
      expect(vols[i]).toBeGreaterThan(vols[i - 1]);
      expect(tops[i]).toBeGreaterThan(tops[i - 1]);
    }
  });

  it('losse letters houden afstand, ook als de letterafstand negatief is (met melding)', async () => {
    const res = await raw(params({ text: 'AVATAR', font: 'bundled:montserrat', letterH: 30, spacing: -4 }), (out) => {
      const pr = out.parts.map((p) => p.solid.project());
      for (let i = 0; i < pr.length; i++)
        for (let j = i + 1; j < pr.length; j++) expect(pr[i].offset(0.25).intersect(pr[j].offset(0.25)).area()).toBeLessThan(1e-6);
      return out;
    });
    expect(res.warnings!.join(' ')).toMatch(/niet raken/);
  });

  it('aan elkaar: één stuk per woord, puffs vloeien samen', async () => {
    await raw(params({ text: 'Party Boot', font: 'bundled:fredoka', letterH: 40, join: 'samen', spacing: -3 }), (out) => {
      expect(out.parts.map((p) => p.name)).toEqual(['1: Party', '2: Boot']);
      for (const p of out.parts) expect(p.solid.decompose().length, p.name).toBe(1);
      expect(out.parts[0].solid.intersect(out.parts[1].solid).volume()).toBeLessThan(1e-6);
    });
    // a positive spacing does not join and says so
    const res = await buildTool(M, tool, params({ text: 'Hi', font: 'bundled:fredoka', join: 'samen', spacing: 2 }));
    expect(res.warnings.join(' ')).toMatch(/negatief/);
  });

  it('pufferjas: naden drukken in maar snijden nooit door', async () => {
    const base = { text: 'O', font: 'bundled:bungee', letterH: 60, fluff: 60, thick: 12, foot: 0 };
    const plain = await raw(params(base), (out) => ({ v: out.parts[0].solid.volume(), a: out.parts[0].solid.slice(0.3).area() }));
    for (const seams of ['h', 'v', 'd', 'ruit'])
      await raw(params({ ...base, seams, seamGap: 8, seamDepth: 6 }), (out) => {
        const s = out.parts[0].solid;
        expect(s.status()).toBe('NoError');
        expect(s.decompose().length, seams).toBe(1);
        expect(s.genus(), seams).toBe(1);
        // pressed in: less volume, but every bit of the outline keeps material above the bed
        expect(s.volume(), seams).toBeLessThan(plain.v * 0.97);
        expect(s.volume(), seams).toBeGreaterThan(plain.v * 0.5);
        expect(s.slice(0.3).area(), seams).toBeGreaterThan(plain.a * 0.97);
      });
  });

  it('plaat met rand: één stuk, letters bovenop de plaat, kleurwissel in de info', async () => {
    const res = await raw(params({ text: 'Lieve|Mila', font: 'bundled:fredoka', letterH: 30, back: 'plate', rim: 4, plateT: 2 }), (out) => {
      expect(out.parts.length).toBe(1);
      const s = out.parts[0].solid;
      expect(s.decompose().length).toBe(1);
      expect(s.slice(1).area()).toBeGreaterThan(s.slice(2.4).area() * 1.3);
      return out;
    });
    expect(res.info!.map((i) => i.title)).toContain('Kleurwissel (optioneel)');
  });

  it('balk: elke regel één stuk', async () => {
    await raw(params({ text: 'ROOS|TIM', font: 'bundled:bungee', letterH: 30, back: 'bar' }), (out) => {
      expect(out.parts.length).toBe(2);
      for (const p of out.parts) expect(p.solid.decompose().length, p.name).toBe(1);
    });
  });

  it('magneet: een open kamer in de achterkant met een schuin (45°) dak', async () => {
    const opts = { text: 'O', font: 'bundled:bungee', letterH: 50, thick: 10, fluff: 80 };
    const [plain, mag] = await Promise.all([
      buildTool(M, tool, params(opts)),
      buildTool(M, tool, params({ ...opts, hang: 'magnet', magD: 8, magH: 2 })),
    ]);
    const lost = plain.parts[0].volume - mag.parts[0].volume;
    expect(lost).toBeGreaterThan(Math.PI * 16 * 2);
    expect(overhangArea(mag.parts[0])).toBeLessThan(1);
    // too thin for a magnet: a warning instead
    const thin = await buildTool(M, tool, params({ text: 'l', font: 'bundled:montserrat', letterH: 15, hang: 'magnet', magD: 10, magH: 3 }));
    expect(thin.warnings.join(' ')).toMatch(/magneet/);
  });

  it('ophangoog: één stuk met een extra gat', async () => {
    const opts = { text: 'SAM', font: 'bundled:bungee', letterH: 30, join: 'samen', spacing: -2.5 };
    const plain = await raw(params(opts), (out) => out.parts[0].solid.genus());
    await raw(params({ ...opts, hang: 'eye' }), (out) => {
      expect(out.parts.length).toBe(1);
      expect(out.parts[0].solid.genus()).toBe(plain + 1);
      expect(out.parts[0].solid.decompose().length).toBe(1);
    });
  });

  it('kleuren: regenboog geeft per letter een eigen kleur', async () => {
    const res = await buildTool(M, tool, params({ text: 'Regen', colors: 'rainbow' }));
    expect(new Set(res.parts.map((p) => p.color)).size).toBe(5);
    const pastel = await buildTool(M, tool, params({ text: 'Abc', colors: 'pastel' }));
    expect(pastel.parts.every((p) => p.material === 'pla-matte')).toBe(true);
  });

  it('te lang voor de printer: een duidelijke maatfout (die het verkleinen gebruikt)', async () => {
    const mini = PRINTERS.find((p) => p.x <= 180)!;
    const p = params({ text: 'Supercalifragilistic', letterH: 60, join: 'samen', spacing: -3 });
    await testAssets.ensure(tool.assets!(p));
    expect(() => tool.build(p, { M, printer: mini, assets: testAssets })).toThrow(/\(\d+ × \d+ × \d+ mm\)/);
    collect();
    // separate letters always fit (each letter is its own part)
    const res = await buildTool(M, tool, params({ text: 'Supercalifragilistic', letterH: 60 }), mini);
    for (const part of res.parts) expect(fitsOn(mini, part.size)).toBe(true);
  });

  it('een naam van 6 letters bouwt vlot (normale kwaliteit)', async () => {
    const t0 = performance.now();
    await buildTool(M, tool, params({ text: 'Puffy!', quality: 'normal' }));
    expect(performance.now() - t0).toBeLessThan(6000);
  });

  it('lege tekst of alleen onbekende tekens: een gebruikersfout', async () => {
    await expect(buildTool(M, tool, params({ text: '   ' }))).rejects.toThrow(/Typ een naam/);
    await expect(buildTool(M, tool, params({ text: '☃' }))).rejects.toThrow(/geen tekens/);
  });
});
