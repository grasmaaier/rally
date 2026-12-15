import type { CrossSection, Manifold, ManifoldToplevel, Vec2 } from 'manifold-3d';
import { fitsOn } from '../core/printer';
import { keep } from '../core/registry';
import { UserError, num, str, type BuildContext, type BuildOutput, type Params, type PartOut, type SceneItem, type ToolDef } from '../core/types';
import { artAssets, artParams, buildArtwork, grow, meshOf, stackSlabs, thinArea } from '../geom/artwork';
import { mul, rotX, rotY, roundedRect, translation } from '../geom/helpers';

/*
 * Paper embosser (droogstempel): a male die with the raised design and a
 * female die with the matching recess, so paper pressed between them comes out
 * with the design raised.
 *
 * Reading direction: the front of the paper (where the design stands up and
 * reads correctly) faces the female die. Seen from its face, the male die reads
 * correctly and the female die is mirrored. Both dies print face up; the
 * female's recess is the male's relief mirrored left-right, grown by the paper
 * thickness plus a little play, so the two register when the female is turned
 * over about the y axis onto the male.
 */

const DRAFT = Math.tan((20 * Math.PI) / 180); // side walls of the relief lean in by 20°
const MIN_LINE = 0.7; // thinnest part of a design that still embosses with a 0.4 mm nozzle

const isMode = (...v: string[]) => (p: Params) => v.includes(str(p, 'mode'));

export const embosserTool: ToolDef = {
  id: 'droogstempel',
  name: 'Droogstempel (reliëftang)',
  short: 'Droogstempel',
  icon: 'M3 15h8l2-3 2 3h6v3H3zM5 6h14v3h-6l-1 2-1-2H5z',
  description: 'Reliëf in papier drukken: een patrijs (opstaand ontwerp) en een matrijs (gespiegelde uitsparing) die precies op elkaar passen. Als losse platen voor een boekpers of als handtang met verwisselbare stempelplaatjes.',
  params: [
    ...artParams({ multi: false, design: 'krans', size: 32, maxSize: 120 }),
    { type: 'group', label: 'Uitvoering' },
    {
      type: 'select', key: 'mode', label: 'Uitvoering', default: 'plates',
      options: [
        { value: 'plates', label: 'Losse platen met paspennen (boekpers of hamer)' },
        { value: 'tang', label: 'Handtang (zoals een notarisstempel)' },
      ],
    },
    { type: 'group', label: 'Reliëf' },
    { type: 'number', key: 'depth', label: 'Reliëfdiepte', min: 0.4, max: 1.2, step: 0.05, unit: 'mm', default: 0.8, scale: false, help: 'Dun papier: 0,5 mm; karton tot 1,2 mm.' },
    {
      type: 'number', key: 'paper', label: 'Papierdikte', min: 0.1, max: 0.4, step: 0.01, unit: 'mm', default: 0.2, scale: false,
      help: '80 g/m² ≈ 0,1 mm, 160–200 g/m² ≈ 0,2 mm, 300 g/m² ≈ 0,35 mm. De matrijs krijgt deze ruimte rondom.',
    },
    { type: 'number', key: 'play', label: 'Extra speling', min: 0, max: 0.3, step: 0.01, unit: 'mm', default: 0.1, scale: false, help: 'Bovenop de papierdikte, voor printtoleranties.' },
    { type: 'number', key: 'edgeR', label: 'Afronding reliëf', min: 0, max: 0.6, step: 0.05, unit: 'mm', default: 0.3, scale: false, help: 'Ronde bovenranden snijden niet door het papier.' },
    { type: 'number', key: 'rim', label: 'Afschuining rand matrijs', min: 0, max: 0.8, step: 0.05, unit: 'mm', default: 0.4, scale: false, help: 'Schuine rand van de uitsparing: het papier buigt er zacht overheen.' },
    { type: 'group', label: 'Platen', show: isMode('plates') },
    { type: 'number', key: 'plateT', label: 'Dikte plaat', min: 3, max: 10, step: 0.5, unit: 'mm', default: 4, scale: false, show: isMode('plates') },
    { type: 'number', key: 'margin', label: 'Rand rond het ontwerp', min: 3, max: 20, step: 0.5, unit: 'mm', default: 6, scale: false, show: isMode('plates') },
    { type: 'group', label: 'Handtang', show: isMode('tang') },
    { type: 'number', key: 'handleL', label: 'Lengte handvatten', min: 60, max: 160, step: 1, unit: 'mm', default: 95, scale: true, show: isMode('tang'), help: 'Langer = meer kracht (hefboom).' },
    { type: 'number', key: 'reach', label: 'Extra diepte bek', min: 0, max: 30, step: 1, unit: 'mm', default: 4, scale: false, show: isMode('tang'), help: 'Hoe ver het ontwerp van de papierrand kan komen. Dieper = minder kracht.' },
    {
      type: 'select', key: 'hinge', label: 'Scharnier', default: 'M4', show: isMode('tang'),
      options: [
        { value: 'M4', label: 'Bout M4 met borgmoer' },
        { value: 'M3', label: 'Bout M3 met borgmoer' },
        { value: 'print', label: 'Geprinte pen met klemkap' },
      ],
    },
  ],
  presets: [
    { name: 'Lauwerkrans (platen)', values: { design: 'krans', size: 32, mode: 'plates' } },
    { name: 'Monogram handtang', values: { design: 'monogram', text: 'AV', font: 'bundled:dm-serif-display', size: 32, mode: 'tang', depth: 0.7 } },
    { name: 'Ex libris met tekst', values: { design: 'krans', size: 30, text: 'EX LIBRIS', textH: 5, font: 'bundled:montserrat', mode: 'plates', margin: 5 } },
    { name: 'Bloem op karton', values: { design: 'bloem', size: 40, mode: 'plates', depth: 1.1, paper: 0.35, plateT: 5 } },
    { name: 'Eigen SVG handtang', values: { design: 'svg', size: 30, mode: 'tang' } },
  ],
  randomize: () => {
    const designs = ['krans', 'monogram', 'bloem'];
    const design = designs[Math.floor(Math.random() * designs.length)];
    return {
      design,
      size: 24 + Math.round(Math.random() * 16),
      depth: 0.5 + Math.round(Math.random() * 12) * 0.05,
      text: design === 'monogram' ? ['AB', 'JV', 'MK', 'SL'][Math.floor(Math.random() * 4)] : '',
    };
  },
  assets: artAssets,
  build: buildEmbosser,
};

/** Relief and cavity outlines of one design, for a given relief depth, paper and play. */
export interface DieShape {
  /** Male relief outline at height z above the die face (0 … depth), or null above the top. */
  male(z: number): CrossSection | null;
  /** Female cavity outline at depth d below its face (in the male's orientation, not yet mirrored). */
  cavity(d: number): CrossSection | null;
  depth: number;
  /** depth of the cavity (relief + play) */
  cavityDepth: number;
  /** how far the cavity reaches beyond the design at the face */
  spread: number;
}

export function dieShape(art: CrossSection, depth: number, paper: number, play: number, edgeR: number, rim: number): DieShape {
  const r = Math.min(edgeR, depth * 0.6);
  const R = paper + play;
  const cache = new Map<number, CrossSection | null>();
  const male = (z: number): CrossSection | null => {
    if (z > depth + 1e-6) return null;
    const zc = Math.max(0, z);
    const key = Math.round(zc * 1000);
    if (cache.has(key)) return cache.get(key)!;
    // the design is the outline at mid-height; the walls lean in by the draft angle
    let inset = DRAFT * (zc - depth / 2);
    const fromTop = depth - zc;
    if (r > 0 && fromTop < r) inset += r - Math.sqrt(r * r - (r - fromTop) * (r - fromTop));
    const cs = grow(art, -inset);
    const out = cs.isEmpty() ? null : cs;
    cache.set(key, out);
    return out;
  };
  const cavity = (d: number): CrossSection | null => {
    // clear the relief plus a layer of paper all round: sample the relief just below this level, grown by the rest of R
    const parts: CrossSection[] = [];
    for (const f of [0, 0.35, 0.7, 1]) {
      const delta = f * R;
      // half a print layer lower: the male is printed in slabs too, each as wide as its middle
      const m = male(paper + d - delta - 0.1);
      if (m) parts.push(grow(m, Math.sqrt(Math.max(0, R * R - delta * delta)) + Math.max(0, rim - d)));
    }
    if (!parts.length) return null;
    return parts.reduce((a, b) => a.add(b));
  };
  return { male, cavity, depth, cavityDepth: depth + play, spread: R / Math.cos(Math.atan(DRAFT)) + rim + DRAFT * depth / 2 };
}

function maleRelief(M: ManifoldToplevel, die: DieShape, z0: number): Manifold | null {
  return stackSlabs(M, z0 - 0.02, z0 + die.depth, (z) => die.male(z - z0), 0.2);
}

/** Cavity solid to subtract, for a die whose face is at z = top; `mirror` mirrors it left-right. */
function cavitySolid(M: ManifoldToplevel, die: DieShape, top: number, mirror: boolean): Manifold | null {
  return stackSlabs(M, top - die.cavityDepth, top + 0.05, (z) => {
    // the widest outline of the slab (its upper end, nearest the face)
    const c = die.cavity(Math.max(0, top - z - 0.1));
    return c && mirror ? c.mirror([1, 0]) : c;
  }, 0.2);
}

/** The paper after embossing: a sheet (x0…x1, y0…y1) with the design raised (front side up), for the preview. */
function embossedPaper(M: ManifoldToplevel, die: DieShape, paper: number, x0: number, x1: number, y0: number, y1: number): Manifold {
  const sheet = M.Manifold.cube([x1 - x0, y1 - y0, paper], false).translate([x0, y0, 0]);
  const inside = maleRelief(M, die, 0);
  const outside = stackSlabs(M, 0, die.depth + paper, (z) => {
    const m = die.male(z - paper);
    return m ? grow(m, paper) : null;
  }, 0.2);
  let out = outside ? sheet.add(outside) : sheet;
  if (inside) out = out.subtract(inside);
  return out;
}

/** Extrude a profile drawn in the (x, z) plane along y, from y0 to y1. */
function extrudeY(cs: CrossSection, y0: number, y1: number): Manifold {
  return cs.extrude(y1 - y0).rotate([90, 0, 0]).translate([0, y1, 0]);
}

const poly = (M: ManifoldToplevel, pts: Vec2[]) => keep(new M.CrossSection([pts], 'NonZero'));
const fmt = (v: number, d = 1) => v.toFixed(d).replace('.', ',');

function buildEmbosser(p: Params, ctx: BuildContext): BuildOutput {
  const { M } = ctx;
  const art = buildArtwork(M, p, ctx.assets, { multi: false });
  const warnings = [...art.warnings];
  const depth = num(p, 'depth');
  const paper = num(p, 'paper');
  const play = num(p, 'play');
  const rim = num(p, 'rim');
  const thin = thinArea(art.all, MIN_LINE);
  if (thin > 0)
    warnings.push(`Delen van het ontwerp zijn smaller dan ${fmt(MIN_LINE)} mm (${thin.toFixed(1)} mm²): te fijn voor een 0,4-mm-nozzle en ze drukken nauwelijks in het papier. Maak het ontwerp groter of de lijnen dikker.`);
  const tang = str(p, 'mode') === 'tang';
  const design = tang ? art.all.rotate(-90) : art.all;
  const die = dieShape(design, depth, paper, play, num(p, 'edgeR'), rim);
  // ridges of the female die between close parts of the design
  const face0 = die.cavity(0);
  if (face0) {
    const b = face0.bounds();
    const field = M.CrossSection.square([b.max[0] - b.min[0] + 4, b.max[1] - b.min[1] + 4], true).translate([(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2]);
    const ridges = thinArea(field.subtract(face0), 0.6);
    if (ridges > 0)
      warnings.push(`Openingen in het ontwerp smaller dan ongeveer ${fmt(2 * die.spread + 0.6)} mm worden in de matrijs te dunne randjes (${ridges.toFixed(1)} mm²): daar wordt het reliëf minder scherp. Maak het ontwerp groter of het papier dunner.`);
  }
  const out = tang ? buildTang(p, ctx, die, design) : buildPlates(p, ctx, die, art.width, art.height);
  out.warnings = [...warnings, ...(out.warnings ?? [])];
  out.tips = [
    'Leesrichting: de voorkant van het papier (waar het ontwerp omhoog komt en goed leesbaar is) ligt tegen de matrijs, de plaat met de uitsparing. De patrijs met het opstaande reliëf zit aan de achterkant.',
    'Print beide stempels met de bedrukte kant naar boven, 4 wanden en 100% vulling (of 5 wanden): dan geven ze niet mee onder druk. PLA is harder dan PETG en geeft het scherpste reliëf.',
    `De uitsparing is ${fmt(paper + play, 2)} mm ruimer dan het reliëf (papier ${fmt(paper, 2)} + speling ${fmt(play, 2)} mm) en ${fmt(die.cavityDepth, 2)} mm diep.`,
    ...(out.tips ?? []),
  ];
  return out;
}

// ---------------------------------------------------------------------------
// Loose plates with alignment pins

function buildPlates(p: Params, { M, printer }: BuildContext, die: DieShape, w: number, h: number): BuildOutput {
  const paper = num(p, 'paper');
  const plateT = num(p, 'plateT');
  const margin = num(p, 'margin');
  const femaleT = Math.max(plateT, die.cavityDepth + 2.5);
  const pw = Math.max(20, w + 2 * margin + 2 * die.spread);
  const ph = Math.max(24, h + 2 * margin + 2 * die.spread);
  const spine = 12;
  const totalW = pw + spine;
  if (!fitsOn(printer, [totalW, ph, femaleT])) throw new UserError(`De platen zijn te groot voor deze printer (${totalW.toFixed(0)} × ${ph.toFixed(0)} × ${femaleT} mm). Maak het ontwerp kleiner.`);
  // the plate outline: design area plus a spine with the pins on the -x side
  const outline = roundedRect(M, totalW, ph, 3).translate([-spine / 2, 0]);
  const pinX = -pw / 2 - spine / 2;
  const pins: { y: number; d: number }[] = [
    { y: ph / 2 - 6, d: 4 },
    { y: -ph / 2 + 8, d: 5 },
  ];
  const pinLen = paper + femaleT - 0.8;
  let male = outline.extrude(plateT);
  const relief = maleRelief(M, die, plateT);
  if (relief) male = male.add(relief);
  for (const pin of pins) {
    const r = pin.d / 2;
    const body = M.Manifold.cylinder(pinLen - 0.6 + 0.02, r, r, 40).translate([pinX, pin.y, plateT - 0.01]);
    const tip = M.Manifold.cylinder(0.6, r, r - 0.6, 40).translate([pinX, pin.y, plateT + pinLen - 0.61]);
    male = male.add(body).add(tip);
  }
  // female: mirrored left-right, so it registers when turned over about the y axis
  let female = outline.mirror([1, 0]).extrude(femaleT);
  const cav = cavitySolid(M, die, femaleT, true);
  if (cav) female = female.subtract(cav);
  for (const pin of pins) female = female.subtract(M.Manifold.cylinder(femaleT + 2, pin.d / 2 + 0.15, pin.d / 2 + 0.15, 40).translate([-pinX, pin.y, -1]));

  const parts: PartOut[] = [
    { name: 'Patrijs (onder, opstaand reliëf)', solid: male, material: 'pla-basic', select: 'male' },
    { name: 'Matrijs (boven, uitsparing)', solid: female, material: 'pla-basic', select: 'female' },
  ];
  // closed: the female turned over about the y axis, its face on the paper
  const scene: SceneItem[] = [
    { kind: 'part', part: 0, matrix: translation(0, 0, 0) },
    { kind: 'part', part: 1, matrix: mul(translation(0, 0, plateT + paper + femaleT), rotY(180)) },
  ];
  const sheetW = pw + 4;
  const sheetH = ph + 16;
  const embossed = embossedPaper(M, die, paper, -sheetW / 2, sheetW / 2, -sheetH / 2, sheetH / 2);
  scene.push({ kind: 'mesh', mesh: meshOf(embossed.translate([totalW / 2 + sheetW / 2 + 16, 0, 0])), color: '#f7f5ef', material: 'solid', label: 'Papier na het drukken (voorkant)' });
  return {
    parts,
    scene,
    defaultView: 'assembly',
    tips: [
      'Gebruik: leg de patrijs met het reliëf omhoog, het papier erop met de voorkant naar boven (tot vlak voor de paspennen), en de matrijs omgekeerd op de pennen. Druk in een boekpers of bankschroef, of geef een paar tikken met een rubberen hamer.',
      'De paspennen hebben verschillende diktes (4 en 5 mm): de matrijs past maar op één manier.',
    ],
    info: [
      {
        kind: 'kv',
        title: 'Maten',
        rows: [
          ['Ontwerp', `${w.toFixed(1)} × ${h.toFixed(1)} mm`],
          ['Patrijs', `${totalW.toFixed(1)} × ${ph.toFixed(1)} × ${plateT} mm + reliëf ${fmt(die.depth, 2)} mm`],
          ['Matrijs', `${totalW.toFixed(1)} × ${ph.toFixed(1)} × ${fmt(femaleT)} mm, uitsparing ${fmt(die.cavityDepth, 2)} mm diep`],
          ['Paspennen', 'Ø4 en Ø5 mm; gaten 0,3 mm ruimer'],
          ['Leesrichting', 'Patrijs leest goed, matrijs gespiegeld'],
        ],
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Hand embosser: two arms like pliers, dies as slide-in plates

const BOLTS: Record<string, { hole: number; label: string }> = {
  M3: { hole: 3.4, label: 'M3' },
  M4: { hole: 4.4, label: 'M4' },
  print: { hole: 6.4, label: 'geprinte pen Ø6' },
};
const BOLT_LENGTHS = [16, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 80];

function buildTang(p: Params, { M, printer }: BuildContext, die: DieShape, design: CrossSection): BuildOutput {
  const paper = num(p, 'paper');
  const handleL = num(p, 'handleL');
  const reach = num(p, 'reach');
  const hinge = BOLTS[str(p, 'hinge')] ?? BOLTS.M4;
  const b = design.bounds();
  // insert plates: face Fx (along the arm) × Lv (across), dovetail edges along y
  const im = 2 + die.spread;
  const Fx = Math.max(16, b.max[0] - b.min[0] + 2 * im);
  const Fw = Math.max(16, b.max[1] - b.min[1] + 2 * im);
  if (Fx > 60 || Fw > 60) throw new UserError(`Voor de handtang mag het ontwerp hoogstens ongeveer 50 mm groot zijn (nu ${Fx.toFixed(0)} × ${Fw.toFixed(0)} mm met rand). Kies losse platen of maak het kleiner.`);
  const dd = 2.4; // dovetail depth
  const k = dd * Math.tan((30 * Math.PI) / 180);
  const tb = 4.2;
  const tf = Math.max(tb, die.cavityDepth + dd + 1);
  const cl = 0.15;
  const gap = 0.3; // between the two arms at the hinge
  const JW = Math.max(2 * 9 + gap, Fw + 2.4);
  const T = (JW - gap) / 2;
  const Lv = JW - 2.4;
  const Rb = Math.max(8, hinge.hole / 2 + 5.5);
  const halfJaw = Fx / 2 + k + cl + 4;
  const xJ = Rb + 2 + halfJaw + reach;
  const Hb = 9; // height of the bars beside the paper
  const Hh = 12; // handle thickness
  const G = 16; // room for the fingers between the handles when closed
  const zA = (G + Hh) / 2;
  const Yc = JW / 2;
  const faceA = -(tb - dd); // jaw face of the lower arm
  const faceB = paper + (tf - dd); // jaw face of the upper arm

  const trap = (zFloor: number, zMouth: number, wide: number, narrow: number, extra: number): Vec2[] => {
    const s = Math.sign(zMouth - zFloor);
    return [
      [xJ - wide / 2, zFloor],
      [xJ + wide / 2, zFloor],
      [xJ + narrow / 2, zMouth],
      [xJ + narrow / 2, zMouth + s * extra],
      [xJ - narrow / 2, zMouth + s * extra],
      [xJ - narrow / 2, zMouth],
    ];
  };
  const keyRib = (zFloor: number, dir: number) =>
    poly(M, dir > 0 ? [[xJ + Fx / 4 - 0.6, zFloor - 0.01], [xJ + Fx / 4 + 0.6, zFloor - 0.01], [xJ + Fx / 4, zFloor + 0.6]] : [[xJ + Fx / 4 - 0.6, zFloor + 0.01], [xJ + Fx / 4, zFloor - 0.6], [xJ + Fx / 4 + 0.6, zFloor + 0.01]]);
  const handleBar = (z: number) => M.CrossSection.hull([M.CrossSection.circle(Hh / 2 + 1, 32).translate([-Rb * 0.8, (z * Rb * 0.8) / handleL]), M.CrossSection.circle(Hh / 2, 32).translate([-handleL, z])]);
  const boss = M.CrossSection.circle(Rb, 48);
  const hole = M.CrossSection.circle(hinge.hole / 2, 32);

  // lower arm A: jaw under the paper, handle on top; y from 0 (bed side) to JW
  const jawA = M.CrossSection.square([2 * halfJaw, 11], false).translate([xJ - halfJaw, faceA - 11]);
  const barA = M.CrossSection.square([xJ - halfJaw + 1, Hb], false).translate([0, faceA - Hb]);
  const chanA = poly(M, trap(-tb, faceA, Fx + 2 * k + 2 * cl, Fx + 2 * cl, 3)).subtract(keyRib(-tb, 1));
  let armA = extrudeY(M.CrossSection.union([boss, barA, handleBar(zA)]).subtract(hole), 0, T);
  armA = armA.add(extrudeY(jawA, 0, JW)).subtract(extrudeY(chanA, 1.2, JW + 1)).subtract(extrudeY(hole, -1, JW + 1));
  // upper arm B: jaw over the paper, handle underneath; y from T + gap to JW
  const jawB = M.CrossSection.square([2 * halfJaw, dd + 8.6], false).translate([xJ - halfJaw, faceB]);
  const barB = M.CrossSection.square([xJ - halfJaw + 1, Hb], false).translate([0, faceB]);
  const chanB = poly(M, trap(paper + tf, faceB, Fx + 2 * k + 2 * cl, Fx + 2 * cl, 3)).subtract(keyRib(paper + tf, -1));
  let armB = extrudeY(M.CrossSection.union([boss, barB, handleBar(-zA)]).subtract(hole), T + gap, JW);
  armB = armB.add(extrudeY(jawB, 0, JW)).subtract(extrudeY(chanB, -1, JW - 1.2)).subtract(extrudeY(hole, -1, JW + 1));

  // slide-in dies, printed face up: dovetail at the bottom, the V-groove matches the key rib
  const insert = (thick: number, groveU: number) => {
    const prof = poly(M, [
      [-Fx / 2 - k, 0],
      [Fx / 2 + k, 0],
      [Fx / 2, dd],
      [Fx / 2, thick],
      [-Fx / 2, thick],
      [-Fx / 2, dd],
    ]).subtract(poly(M, [[groveU - 0.8, -0.01], [groveU + 0.8, -0.01], [groveU, 0.8]]));
    return extrudeY(prof, -Lv / 2, Lv / 2);
  };
  let male = insert(tb, Fx / 4);
  const relief = maleRelief(M, die, tb);
  if (relief) male = male.add(relief);
  // the female is turned over about the y axis to fit the upper jaw: (u, v) → (-u, v)
  let female = insert(tf, -Fx / 4);
  const cav = cavitySolid(M, die, tf, true);
  if (cav) female = female.subtract(cav);

  const parts: PartOut[] = [
    // printed lying flat: A with its y = 0 side on the bed, B with its y = JW side
    { name: 'Onderarm (patrijs)', solid: armA.rotate([90, 0, 0]), material: 'pla-basic', select: 'armA' },
    { name: 'Bovenarm (matrijs)', solid: armB.rotate([-90, 0, 0]), material: 'pla-basic', select: 'armB' },
    { name: 'Stempelplaatje patrijs', solid: male, material: 'pla-basic', select: 'male' },
    { name: 'Stempelplaatje matrijs', solid: female, material: 'pla-basic', select: 'female' },
  ];
  for (const part of parts.slice(0, 2)) {
    const bb = part.solid.boundingBox();
    const size: [number, number, number] = [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]];
    if (!fitsOn(printer, size)) throw new UserError(`De handtang is te lang voor deze printer (${size[0].toFixed(0)} × ${size[1].toFixed(0)} × ${size[2].toFixed(0)} mm). Maak de handvatten korter.`);
  }
  const scene: SceneItem[] = [
    { kind: 'part', part: 0, matrix: rotX(-90) },
    { kind: 'part', part: 1, matrix: rotX(90) },
    { kind: 'part', part: 2, matrix: translation(xJ, Yc, -tb) },
    { kind: 'part', part: 3, matrix: mul(translation(xJ, Yc, paper + tf), rotY(180)) },
  ];
  let boltInfo: string;
  if (str(p, 'hinge') === 'print') {
    const d = 6;
    const headH = 2.4;
    const capH = 3;
    const shaft = headH + JW + capH - 0.2;
    const pin = M.Manifold.union([M.Manifold.cylinder(headH, d / 2 + 2.5, d / 2 + 2.5, 40), M.Manifold.cylinder(shaft - 0.5, d / 2, d / 2, 40), M.Manifold.cylinder(0.5, d / 2, d / 2 - 0.5, 40).translate([0, 0, shaft - 0.5])]);
    const cap = M.Manifold.cylinder(capH, d / 2 + 2.5, d / 2 + 2.5, 40).subtract(M.Manifold.cylinder(capH + 2, d / 2, d / 2, 40).translate([0, 0, -1]));
    parts.push({ name: 'Scharnierpen', solid: pin, material: 'pla-basic', select: 'pin' }, { name: 'Klemkap', solid: cap, material: 'pla-basic', select: 'pin' });
    scene.push({ kind: 'part', part: parts.length - 2, matrix: mul(translation(0, -headH, 0), rotX(-90)) }, { kind: 'part', part: parts.length - 1, matrix: mul(translation(0, JW, 0), rotX(-90)) });
    boltInfo = 'Geprinte pen Ø6 met klemkap (kap erop drukken, eventueel een druppel lijm)';
  } else {
    const need = JW + 2 + (hinge.label === 'M3' ? 4 : 5);
    const len = BOLT_LENGTHS.find((l) => l >= need) ?? need;
    boltInfo = `${hinge.label} × ${len} mm, 2 sluitringen en een borgmoer (niet te vast: de armen moeten vrij draaien)`;
    const r = (hinge.hole - 0.4) / 2;
    const bolt = M.Manifold.cylinder(len, r, r, 24).rotate([90, 0, 0]).translate([0, JW + 1, 0]);
    scene.push({ kind: 'mesh', mesh: meshOf(bolt), color: '#9aa4b2', material: 'ghost', label: 'Bout' });
  }
  // the paper between the jaws after pressing
  const sheet = embossedPaper(M, die, paper, Rb + 1 - xJ, Fx / 2 + 30, -Lv / 2 - 12, Lv / 2 + 12);
  scene.push({ kind: 'mesh', mesh: meshOf(sheet.translate([xJ, Yc, 0])), color: '#f7f5ef', material: 'solid', label: 'Papier' });
  const ma = handleL / xJ;
  return {
    parts,
    scene,
    defaultView: 'assembly',
    tips: [
      'De armen printen plat met de bek rechtop: geen support nodig. Gebruik 5 wanden en 40% vulling voor stevige armen.',
      'Schuif de stempelplaatjes in de bek tot de aanslag (het groefje in de onderkant over het ribbeltje). Ze zijn verwisselbaar: print een nieuw paar voor een ander ontwerp.',
      'Gebruik: steek het papier met de voorkant naar boven tussen de bekken (de matrijs zit boven) en knijp de handvatten stevig samen. Een elastiekje om de handvatten houdt de bek open.',
    ],
    info: [
      {
        kind: 'kv',
        title: 'Handtang',
        rows: [
          ['Stempelplaatjes', `${Fx.toFixed(1)} × ${Lv.toFixed(1)} mm (patrijs ${tb} mm, matrijs ${fmt(tf)} mm dik)`],
          ['Afstand ontwerp tot papierrand', `${(xJ - Rb).toFixed(0)} mm`],
          ['Hefboom', `${fmt(ma)} × (handvat ${handleL.toFixed(0)} mm, bek ${xJ.toFixed(0)} mm)`],
          ['Armen', `${(2 * T + gap).toFixed(1)} mm breed samen, elk ${T.toFixed(1)} mm dik`],
          ['Scharnier', boltInfo],
        ],
      },
    ],
  };
}
