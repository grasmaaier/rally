import { beforeAll, describe, expect, it } from 'vitest';
import type { CrossSection, Manifold, ManifoldToplevel, Mat4 } from 'manifold-3d';
import { initManifold } from '../src/core/manifold';
import { DEFAULT_PRINTER, fitsOn } from '../src/core/printer';
import { collect } from '../src/core/registry';
import { defaultsOf, type BuildOutput, type Params } from '../src/core/types';
import { buildArtwork } from '../src/geom/artwork';
import { rotY } from '../src/geom/helpers';
import { stampsTool as tool } from '../src/tools/stamps';
import { buildTool, overhangArea, testAssets } from './helpers';

let M: ManifoldToplevel;
beforeAll(async () => {
  M = await initManifold();
});

type P = [number, number];
const rect = (x0: number, y0: number, x1: number, y1: number): P[] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];
const circle = (cx: number, cy: number, r: number): P[] => Array.from({ length: 48 }, (_, i): P => [cx + r * Math.cos((i / 48) * Math.PI * 2), cy + r * Math.sin((i / 48) * Math.PI * 2)]);

// a multi-colour drawing as the SVG import delivers it: paint order, a white knock-out, a near-duplicate red
const paths = [
  { color: '#d62828', polygons: [rect(-0.5, -0.5, 0.5, 0)] },
  { color: '#1d4ed8', polygons: [rect(-0.5, 0, 0.5, 0.5)] },
  { color: '#2a9d4b', polygons: [circle(0, 0, 0.15)] },
  { color: '#ffffff', polygons: [rect(0.25, 0.25, 0.4, 0.4)] },
  { color: '#d42a2a', polygons: [rect(-0.4, 0.3, -0.3, 0.4)] },
];
testAssets.putShape('upload:test-colors', { name: 'kleuren.svg', polygons: paths.flatMap((p) => p.polygons), aspect: 1, paths });
testAssets.putShape('upload:test-asym', {
  name: 'L.svg',
  polygons: [[[-0.5, -0.5], [0.5, -0.5], [0.5, -0.2], [-0.2, -0.2], [-0.2, 0.5], [-0.5, 0.5]]],
  aspect: 1,
});
testAssets.putShape('upload:test-thin', {
  name: 'dun.svg',
  polygons: [rect(-0.5, -0.5, 0, 0.5), rect(0.3, -0.5, 0.305, 0.5)],
  aspect: 1,
});
// two single-colour files from one artboard (each normalised on its own, with the way back)
testAssets.putShape('upload:test-left', { name: 'links.svg', polygons: [rect(-0.5, -0.5, 0.5, 0.5)], aspect: 1, origin: { cx: 10, cy: 10, scale: 0.1 } });
testAssets.putShape('upload:test-right', { name: 'rechts.svg', polygons: [rect(-0.5, -0.5, 0.5, 0.5)], aspect: 1, origin: { cx: 40, cy: 10, scale: 0.1 } });

const params = (v: Partial<Params>) => ({ ...defaultsOf(tool.params), ...v }) as Params;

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

/** A block turned over for stamping, its face on z = 0. */
const turned = (block: Manifold) => {
  const m = block.transform(rotY(180) as unknown as Mat4);
  return m.translate([0, 0, -m.boundingBox().min[2]]);
};

const blocks = (out: BuildOutput) => out.parts.filter((p) => p.name.startsWith('Stempel') && !p.name.includes('TPU'));

describe('stempels', () => {
  it.each([...(tool.presets ?? []).map((p) => [p.name, p.values] as const), ['eigen kleuren-SVG', { design: 'svg', designFile: 'upload:test-colors', size: 40 }] as const])(
    '%s: geldig, past en print zonder support',
    async (_n, values) => {
      const res = await buildTool(M, tool, params(values as Partial<Params>));
      for (const part of res.parts) {
        expect(part.volume, part.name).toBeGreaterThan(0);
        expect(fitsOn(DEFAULT_PRINTER, part.size), part.name).toBe(true);
        // 45° steps of the relief foot, the socket roof and the handle only; a few hull slivers
        expect(overhangArea(part), part.name).toBeLessThan(1);
      }
    },
  );

  it('splitst een meerkleurige tekening in één stempel per kleur (wit = papier, bijna gelijke kleuren samen)', async () => {
    const p = params({ design: 'svg', designFile: 'upload:test-colors', size: 40, trap: 0 });
    const art = buildArtwork(M, p, testAssets, { multi: true });
    expect(art.layers.map((l) => l.color)).toEqual(['#d62828', '#1d4ed8', '#2a9d4b']);
    // knock-out: the green circle cuts the red and blue away, white cuts a hole in blue
    expect(art.layers[0].cs.intersect(art.layers[2].cs).area()).toBeLessThan(0.01);
    expect(art.layers[1].cs.intersect(art.layers[2].cs).area()).toBeLessThan(0.01);
    expect(art.layers[1].cs.area()).toBeCloseTo(20 * 40 - (Math.PI * 36) / 2 - 36 - 16, -1);
    collect();
    const res = await buildTool(M, tool, p);
    const stamps = res.parts.filter((x) => x.name.startsWith('Stempel'));
    expect(stamps.map((s) => s.color)).toEqual(['#d62828', '#1d4ed8', '#2a9d4b']);
    expect(res.parts.find((x) => x.name === 'Handvat')!.quantity).toBe(3);
    // the coloured result is shown on the paper in the assembled view
    expect(res.scene!.filter((s) => s.kind === 'mesh' && s.material === 'solid').map((s) => (s as { color: string }).color)).toEqual(['#d62828', '#1d4ed8', '#2a9d4b']);
    // 'everything in one stamp' gives one
    const single = await buildTool(M, tool, params({ design: 'svg', designFile: 'upload:test-colors', colorMode: 'single' }));
    expect(single.parts.filter((x) => x.name.startsWith('Stempel')).length).toBe(1);
  });

  it('waarschuwt voor overdruk en voor kleuren die tegen elkaar liggen; trap lost dat op', async () => {
    const over = await buildTool(M, tool, params({ design: 'svg', designFile: 'upload:test-colors', knockout: false, trap: 0 }));
    expect(over.warnings.join(' ')).toMatch(/overdruk/);
    const touching = await buildTool(M, tool, params({ design: 'svg', designFile: 'upload:test-colors', trap: 0 }));
    expect(touching.warnings.join(' ')).toMatch(/wit randje/);
    const trapped = await buildTool(M, tool, params({ design: 'svg', designFile: 'upload:test-colors', trap: 0.3 }));
    expect(trapped.warnings.join(' ')).not.toMatch(/wit randje|overdruk/);
  });

  it('trap: elke kleur loopt alleen onder de buurkleuren door, niet het papier op', async () => {
    const p = params({ design: 'svg', designFile: 'upload:test-colors', size: 40, trap: 0.3, round: 0 });
    await raw(p, (out) => {
      const art = buildArtwork(M, p, testAssets, { multi: true });
      const all = art.all;
      const faces = blocks(out).map((b) => b.solid.slice(num(p, 'blockT') + num(p, 'reliefH') - 0.1).mirror([1, 0]));
      // red now overlaps blue along their 40 mm border by ~0.3 mm (and the green circle)
      expect(faces[0].intersect(faces[1]).area()).toBeGreaterThan(40 * 0.3 * 0.8);
      // nothing grows beyond the drawing
      for (const f of faces) expect(f.subtract(all.offset(0.02)).area()).toBeLessThan(0.05);
    });
  });

  it('alle blokken zijn gelijk en vallen op dezelfde plek in de pasmal', async () => {
    const p = params({ design: 'bloem', size: 46, jig: 'frame', jigClear: 0.25 });
    await raw(p, (out) => {
      const bs = blocks(out);
      expect(bs.length).toBe(3);
      const outlines = bs.map((b) => b.solid.slice(1));
      for (const o of outlines.slice(1)) {
        expect(o.area()).toBeCloseTo(outlines[0].area(), 3);
        expect(o.subtract(outlines[0]).area() + outlines[0].subtract(o).area()).toBeLessThan(1e-3);
      }
      const frame = out.parts.find((x) => x.name.startsWith('Pasmal'))!.solid;
      for (const b of bs) {
        const t = turned(b.solid);
        expect(t.intersect(frame).volume()).toBeLessThan(1e-3);
        // the play is 0.25 mm: a bigger shift hits the frame (or its key rib)
        for (const [dx, dy] of [
          [0.4, 0],
          [-0.4, 0],
          [0, 0.4],
          [0, -0.4],
        ])
          expect(t.translate([dx, dy, 0]).intersect(frame).volume(), `${dx},${dy}`).toBeGreaterThan(0.01);
        // turned the wrong way round (180°), the notch does not meet the rib
        expect(t.rotate([0, 0, 180]).intersect(frame).volume()).toBeGreaterThan(0.01);
      }
    });
  });

  it('spiegelt het reliëf: de afdruk leest goed', async () => {
    const p = params({ design: 'svg', designFile: 'upload:test-asym', size: 30, colorMode: 'single', round: 0 });
    await raw(p, (out) => {
      const art = buildArtwork(M, p, testAssets, { multi: false }).all;
      const [ax, ay] = centroid(art);
      expect(ax).toBeLessThan(-1);
      const top = num(p, 'blockT') + num(p, 'reliefH') - 0.1;
      // seen from above as printed: mirrored
      const [fx, fy] = centroid(blocks(out)[0].solid.slice(top));
      expect(fx).toBeCloseTo(-ax, 0);
      expect(fy).toBeCloseTo(ay, 0);
      // turned over and pressed on paper: the ink lands the right way round (looking down on the paper)
      const [px, py] = centroid(turned(blocks(out)[0].solid).slice(0.05));
      expect(px).toBeCloseTo(ax, 0);
      expect(py).toBeCloseTo(ay, 0);
    });
  });

  it('losse SVG per kleur: zoals getekend uitgelijnd of elk gecentreerd', async () => {
    const two = { design: 'lagen', layer1File: 'upload:test-left', layer2File: 'upload:test-right', layer1Color: '#d62828', layer2Color: '#1d4ed8', size: 40 };
    const doc = buildArtwork(M, params({ ...two, align: 'document' }), testAssets, { multi: true });
    expect(doc.layers.length).toBe(2);
    const [l1, l2] = doc.layers.map((l) => centroid(l.cs));
    // 30 drawing units apart on a 40-unit-wide drawing scaled to 40 mm
    expect(l2[0] - l1[0]).toBeCloseTo(30, 1);
    // centred, the two squares land on top of each other (shown without knock-out)
    const centred = buildArtwork(M, params({ ...two, align: 'center' }), testAssets, { multi: true, knockout: false });
    const [c1, c2] = centred.layers.map((l) => centroid(l.cs));
    expect(c2[0] - c1[0]).toBeCloseTo(0, 3);
    collect();
    const res = await buildTool(M, tool, params(two));
    expect(res.parts.filter((x) => x.name.startsWith('Stempel')).map((x) => x.color)).toEqual(['#d62828', '#1d4ed8']);
  });

  it('handvat (knop en greep) en TPU-plaat passen zonder botsing op het blok', async () => {
    for (const handle of ['knob', 'grip']) {
      for (const face of ['pla', 'tpu']) {
        await raw(params({ design: 'bloem', size: 50, handle, face, colorMode: 'single' }), (out) => {
          const placedParts = out.scene!.filter((s) => s.kind === 'part').map((s) => {
            const sp = s as { part: number; matrix: number[] };
            return { name: out.parts[sp.part].name, m: out.parts[sp.part].solid.transform(sp.matrix as unknown as Mat4) };
          });
          for (let a = 0; a < placedParts.length; a++)
            for (let b = a + 1; b < placedParts.length; b++) expect(placedParts[a].m.intersect(placedParts[b].m).volume(), `${handle}/${face}: ${placedParts[a].name} ∩ ${placedParts[b].name}`).toBeLessThan(1e-3);
          // the handle rests on the block (no gap)
          const block = placedParts.find((x) => x.name === 'Stempel')!.m;
          const handlePart = placedParts.find((x) => x.name === 'Handvat')!.m;
          expect(handlePart.boundingBox().min[2]).toBeLessThan(block.boundingBox().max[2]);
          if (face === 'tpu') {
            const sheet = out.parts.find((x) => x.name.includes('TPU'))!;
            expect(sheet.material).toBe('tpu-95a-hf');
            expect(sheet.purpose).toBe('flexible');
          }
        });
      }
    }
  });

  it('waarschuwt voor te dunne lijnen', async () => {
    const thin = await buildTool(M, tool, params({ design: 'svg', designFile: 'upload:test-thin', size: 40, colorMode: 'single' }));
    expect(thin.warnings.join(' ')).toMatch(/smaller dan 0,5 mm/);
    const fine = await buildTool(M, tool, params({ design: 'svg', designFile: 'upload:test-asym', size: 40, colorMode: 'single' }));
    expect(fine.warnings).toEqual([]);
  });

  it('te groot voor de printer: melding met de maat', async () => {
    const small = { ...DEFAULT_PRINTER, x: 60, y: 60, z: 60 };
    await expect(buildTool(M, tool, params({ size: 120 }), small)).rejects.toThrow(/\d+ × \d+ × \d+ mm/);
  });
});

function num(p: Params, k: string) {
  return Number(p[k]);
}
