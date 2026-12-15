import { beforeAll, describe, expect, it } from 'vitest';
import type { CrossSection, Manifold, ManifoldToplevel, Mat4 } from 'manifold-3d';
import { initManifold } from '../src/core/manifold';
import { DEFAULT_PRINTER, fitsOn } from '../src/core/printer';
import { collect } from '../src/core/registry';
import { defaultsOf, type BuildOutput, type Params } from '../src/core/types';
import { buildArtwork } from '../src/geom/artwork';
import { embosserTool as tool } from '../src/tools/embosser';
import { buildTool, overhangArea, testAssets } from './helpers';

let M: ManifoldToplevel;
beforeAll(async () => {
  M = await initManifold();
});

// an asymmetric drawing (an "L": heavy on the left and at the bottom), to check mirroring
testAssets.putShape('upload:test-asym', {
  name: 'L.svg',
  polygons: [
    [
      [-0.5, -0.5],
      [0.5, -0.5],
      [0.5, -0.2],
      [-0.2, -0.2],
      [-0.2, 0.5],
      [-0.5, 0.5],
    ],
  ],
  aspect: 1,
});
// a block with a hair-thin line next to it
testAssets.putShape('upload:test-thin', {
  name: 'dun.svg',
  polygons: [
    [
      [-0.5, -0.5],
      [0, -0.5],
      [0, 0.5],
      [-0.5, 0.5],
    ],
    [
      [0.3, -0.5],
      [0.31, -0.5],
      [0.31, 0.5],
      [0.3, 0.5],
    ],
  ],
  aspect: 1,
});

const params = (v: Partial<Params>) => ({ ...defaultsOf(tool.params), ...v }) as Params;

/** Run the tool without the engine (parts stay where the tool put them), then free everything. */
async function raw<T>(p: Params, fn: (out: BuildOutput) => T): Promise<T> {
  await testAssets.ensure(tool.assets!(p));
  try {
    return fn(tool.build(p, { M, printer: DEFAULT_PRINTER, assets: testAssets }));
  } finally {
    collect();
  }
}

function centroid(cs: CrossSection): [number, number] {
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (const poly of cs.toPolygons())
    for (let i = 0; i < poly.length; i++) {
      const [x1, y1] = poly[i];
      const [x2, y2] = poly[(i + 1) % poly.length];
      const c = x1 * y2 - x2 * y1;
      a += c;
      cx += (x1 + x2) * c;
      cy += (y1 + y2) * c;
    }
  return [cx / (3 * a), cy / (3 * a)];
}

const placed = (out: BuildOutput, i: number): Manifold => {
  const s = out.scene!.find((x) => x.kind === 'part' && x.part === i) as { matrix: number[] };
  return out.parts[i].solid.transform(s.matrix as unknown as Mat4);
};

describe('droogstempel', () => {
  it.each([...(tool.presets ?? []).map((p) => [p.name, p.values] as const), ['geprinte pen', { mode: 'tang', hinge: 'print' }] as const, ['M3', { mode: 'tang', hinge: 'M3', design: 'krans' }] as const])(
    '%s: geldig, past en print zonder support',
    async (_n, values) => {
      const res = await buildTool(M, tool, params(values as Partial<Params>));
      for (const part of res.parts) {
        expect(part.volume, part.name).toBeGreaterThan(0);
        expect(fitsOn(DEFAULT_PRINTER, part.size), part.name).toBe(true);
        // stacked 45° steps and hull facets only: no real overhang
        expect(overhangArea(part), part.name).toBeLessThan(0.5);
      }
    },
  );

  it('losse platen: dicht zonder botsing, de uitsparing laat rondom papierdikte vrij', async () => {
    const paper = 0.25;
    await raw(params({ mode: 'plates', design: 'krans', paper, play: 0.1 }), (out) => {
      // the relief area only (the pins have their own play)
      const male = placed(out, 0).intersect(M.Manifold.cube([44, 44, 20], true));
      const female = placed(out, 1);
      expect(male.intersect(female).volume()).toBeLessThan(0.01);
      // the paper (thickness t) fits between the dies everywhere: shifting the female by t in any direction never hits the male relief
      const t = paper;
      for (const [dx, dy, dz] of [
        [0, 0, -t],
        [t, 0, 0],
        [-t, 0, 0],
        [0, t, 0],
        [0, -t, 0],
        [0.7 * t, 0.7 * t, -0.3 * t],
        [-0.7 * t, 0, -0.7 * t],
      ])
        expect(male.intersect(female.translate([dx, dy, dz])).volume(), `${dx},${dy},${dz}`).toBeLessThan(0.05);
      // and it is not much more than that: shifting by 2 mm sideways does hit the relief
      expect(male.intersect(female.translate([2, 0, -0.1])).volume()).toBeGreaterThan(0.5);
      // the pins sit in their holes
      const pinsOnly = out.parts[0].solid.trimByPlane([0, 0, 1], 4 + 1.2);
      expect(pinsOnly.intersect(female).volume()).toBeLessThan(0.01);
    });
  });

  it('matrijs = gespiegelde patrijs + speling; de afdruk leest goed', async () => {
    const p = params({ mode: 'plates', design: 'svg', designFile: 'upload:test-asym', size: 30, plateT: 4, paper: 0.2, play: 0.1, rim: 0 });
    await raw(p, (out) => {
      const art = buildArtwork(M, p, testAssets, { multi: false }).all;
      const [ax, ay] = centroid(art);
      expect(ax).toBeLessThan(-1);
      expect(ay).toBeLessThan(-1);
      // male relief, seen from its face (from above, as printed): reads like the drawing
      const relief = out.parts[0].solid.slice(4 + 0.4).intersect(M.CrossSection.square([40, 40], true));
      const [mx, my] = centroid(relief);
      expect(mx).toBeCloseTo(ax, 0);
      expect(my).toBeCloseTo(ay, 0);
      // female (as printed, face up): the cavity is the mirror image, a bit larger
      const femaleT = out.parts[1].solid.boundingBox().max[2];
      const plate = out.parts[1].solid.slice(femaleT - 0.5);
      const outline = out.parts[1].solid.slice(0.5);
      const cavity = outline.subtract(plate).intersect(M.CrossSection.square([40, 40], true));
      const [fx, fy] = centroid(cavity);
      expect(fx).toBeCloseTo(-ax, 0);
      expect(fy).toBeCloseTo(ay, 0);
      // at the face, the cavity covers the mirrored drawing grown by paper + play
      const mouth = outline.subtract(out.parts[1].solid.slice(femaleT - 0.03));
      expect(art.mirror([1, 0]).offset(0.3, 'Round').subtract(mouth).area()).toBeLessThan(0.05);
      // the embossed paper (front side up) shows the drawing the right way round
      const sheet = out.scene!.find((s) => s.kind === 'mesh' && s.label?.startsWith('Papier')) as { mesh: { positions: Float32Array; indices: Uint32Array } };
      const paper = new M.Manifold(new M.Mesh({ numProp: 3, vertProperties: sheet.mesh.positions, triVerts: sheet.mesh.indices }));
      try {
        const bb = paper.boundingBox();
        const cx = (bb.min[0] + bb.max[0]) / 2;
        const bump = paper.slice(0.2 + 0.8 - 0.05);
        const [bx, by] = centroid(bump);
        expect(bx - cx).toBeCloseTo(ax, 0);
        expect(by).toBeCloseTo(ay, 0);
      } finally {
        paper.delete();
      }
    });
  });

  it('handtang: armen, bekken en stempelplaatjes botsen niet als hij dicht is; het ontwerp staat rechtop richting de bek', async () => {
    const p = params({ mode: 'tang', design: 'svg', designFile: 'upload:test-asym', size: 26, paper: 0.2 });
    await raw(p, (out) => {
      const solids = out.parts.slice(0, 4).map((_, i) => placed(out, i));
      for (let a = 0; a < solids.length; a++)
        for (let b = a + 1; b < solids.length; b++) expect(solids[a].intersect(solids[b]).volume(), `${out.parts[a].name} ∩ ${out.parts[b].name}`).toBeLessThan(0.01);
      // the dies sit in the jaws: the male face at z = 0, the female face at the paper
      expect(solids[2].boundingBox().max[2]).toBeGreaterThan(0.5);
      const maleTop = solids[2].trimByPlane([0, 0, 1], 0.05);
      const femaleBottom = solids[3].boundingBox().min[2];
      expect(femaleBottom).toBeCloseTo(0.2, 2);
      // paper between: shift the upper die by the paper thickness, still free
      expect(maleTop.intersect(solids[3].translate([0, 0, -0.2])).volume()).toBeLessThan(0.05);
      // reading direction: the drawing's top points to the jaw tips (+x), its left side to +y
      const art = buildArtwork(M, p, testAssets, { multi: false }).all;
      const [ax, ay] = centroid(art);
      const relief = solids[2].slice(0.3);
      const [rx, ry] = centroid(relief);
      const xJ = (solids[2].boundingBox().min[0] + solids[2].boundingBox().max[0]) / 2;
      const yC = (solids[2].boundingBox().min[1] + solids[2].boundingBox().max[1]) / 2;
      expect(rx - xJ).toBeCloseTo(ay, 0);
      expect(ry - yC).toBeCloseTo(-ax, 0);
    });
  });

  it('waarschuwt voor te dunne delen', async () => {
    const thin = await buildTool(M, tool, params({ design: 'svg', designFile: 'upload:test-thin', size: 30 }));
    expect(thin.warnings.join(' ')).toMatch(/smaller dan 0,7 mm/);
    const fine = await buildTool(M, tool, params({ design: 'svg', designFile: 'upload:test-asym', size: 30 }));
    expect(fine.warnings.join(' ')).not.toMatch(/smaller dan/);
  });

  it('dikker papier geeft een ruimere uitsparing', async () => {
    const cavityArea = (paper: number) =>
      raw(params({ mode: 'plates', design: 'svg', designFile: 'upload:test-asym', size: 30, paper, rim: 0 }), (out) => {
        const top = out.parts[1].solid.boundingBox().max[2];
        return out.parts[1].solid.slice(0.5).subtract(out.parts[1].solid.slice(top - 0.1)).area();
      });
    const a = await cavityArea(0.1);
    const b = await cavityArea(0.4);
    // the perimeter of the L is about 120 mm: 0.3 mm more play all round ≈ 36 mm² more
    expect(b - a).toBeGreaterThan(25);
  });

  it('te groot voor de printer: duidelijke melding met de maat', async () => {
    const small = { ...DEFAULT_PRINTER, x: 60, y: 60, z: 60 };
    await expect(buildTool(M, tool, params({ size: 110 }), small)).rejects.toThrow(/\d+ × \d+ × \d+ mm/);
  });
});
