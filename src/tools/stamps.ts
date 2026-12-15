import type { CrossSection, Manifold, ManifoldToplevel, Vec2, Vec3 } from 'manifold-3d';
import { fitsOn, usable } from '../core/printer';
import { keep } from '../core/registry';
import { UserError, bool, num, str, type BuildOutput, type Params, type PartOut, type SceneItem, type ToolDef } from '../core/types';
import { INK_COLORS, grow, artAssets, artParams, buildArtwork, colorName, meshOf, narrowGapArea, stackSlabs, thinArea, type ArtLayer } from '../geom/artwork';
import { mul, rotY, roundedRect, roundedRectPoints, translation } from '../geom/helpers';

/*
 * Ink stamps from a drawing, one stamp per colour.
 *
 * Print orientation: the block lies with its back on the bed and the relief on
 * top, so the printing face is the smooth top surface. The relief is the
 * drawing mirrored left-right (x → -x): turned over about the y axis to stamp,
 * it prints the drawing the right way round. The +y side of every block (the
 * top of the print) carries a V-notch; the registration frame has the matching
 * rib, so each colour can only drop in one way and lands in the same place.
 */

const FACE_STRAIGHT = 0.6; // straight part of the relief below the face (mm); below it widens at 45°
const PEG_CLEAR = 0.2;
/** Thinnest line the face can print with a 0.4 mm nozzle (the 45° foot carries it). */
const MIN_LINE = 0.5;
const TPU_SHEET = 1.2;
const TPU_POCKET = 0.8;

const is = (k: string, ...v: string[]) => (p: Params) => v.includes(str(p, k));
const multiDesign = (p: Params) => str(p, 'design') === 'lagen' || str(p, 'colorMode') === 'layers';

export const stampsTool: ToolDef = {
  id: 'stempels',
  name: 'Stempels',
  short: 'Stempels',
  icon: 'M9 3h6v5h-6zM10.5 8h3v4h-3zM4 12h16v4H4zM6 16h12v2H6zM5 20h14',
  description: 'Inktstempels van een tekening of tekst: gespiegeld reliëf op een blok met handvat. Meerkleurig: één stempel per kleur en een pasmal zodat de kleuren precies op elkaar vallen.',
  params: [
    ...artParams({ multi: true, design: 'bloem', size: 50, maxSize: 150 }),
    { type: 'group', label: 'Kleuren' },
    {
      type: 'select', key: 'colorMode', label: 'Kleuren', default: 'layers', show: (p) => str(p, 'design') !== 'lagen',
      options: [
        { value: 'layers', label: 'Eén stempel per kleur' },
        { value: 'single', label: 'Alles in één stempel' },
      ],
    },
    {
      type: 'bool', key: 'knockout', label: 'Uitsparen onder bovenliggende kleuren', default: true, show: multiDesign,
      help: 'Aan: een kleur die bovenop ligt, snijdt de kleuren eronder weg (geen inkt op inkt). Uit: alle kleuren volledig (overdruk).',
    },
    {
      type: 'number', key: 'trap', label: 'Overlap tussen kleuren (trap)', min: 0, max: 0.6, step: 0.05, unit: 'mm', default: 0.2, scale: false, show: multiDesign,
      help: 'Elke kleur loopt zo ver onder de aangrenzende kleur door, zodat een kleine verschuiving geen wit randje geeft.',
    },
    { type: 'group', label: 'Stempel' },
    { type: 'number', key: 'reliefH', label: 'Hoogte reliëf', min: 1.5, max: 3, step: 0.1, unit: 'mm', default: 2, scale: false },
    { type: 'number', key: 'blockT', label: 'Dikte blok', min: 8, max: 20, step: 0.5, unit: 'mm', default: 12, scale: false },
    { type: 'number', key: 'margin', label: 'Rand rond het ontwerp', min: 2, max: 15, step: 0.5, unit: 'mm', default: 4, scale: false },
    {
      type: 'number', key: 'round', label: 'Scherpe punten afronden', min: 0, max: 1, step: 0.05, unit: 'mm', default: 0.25, scale: false,
      help: 'Rondt de scherpe hoeken van het reliëf af, zodat fijne punten niet afbreken. Lijnen dunner dan 2× deze maat verdwijnen.',
    },
    {
      type: 'select', key: 'face', label: 'Stempelvlak', default: 'pla',
      options: [
        { value: 'pla', label: 'Reliëf uit één stuk met het blok' },
        { value: 'tpu', label: 'Losse TPU-stempelplaat (beter inktbeeld)' },
      ],
      help: 'TPU is zacht en neemt inkt gelijkmatiger op. De plaat valt in een uitsparing van het blok; zet hem vast met een druppel lijm of dubbelzijdig tape.',
    },
    { type: 'group', label: 'Handvat' },
    {
      type: 'select', key: 'handle', label: 'Handvat', default: 'knob',
      options: [
        { value: 'knob', label: 'Knop (rond)' },
        { value: 'grip', label: 'Greep (langwerpig)' },
        { value: 'none', label: 'Geen (alleen het blok)' },
      ],
    },
    { type: 'number', key: 'knobD', label: 'Diameter knop', min: 20, max: 50, step: 1, unit: 'mm', default: 30, scale: false, show: is('handle', 'knob') },
    { type: 'number', key: 'handleH', label: 'Hoogte handvat', min: 18, max: 60, step: 1, unit: 'mm', default: 28, scale: false, show: is('handle', 'knob', 'grip') },
    { type: 'group', label: 'Pasmal' },
    {
      type: 'select', key: 'jig', label: 'Pasmal', default: 'frame',
      options: [
        { value: 'frame', label: 'Kader (stempel valt erin)' },
        { value: 'corner', label: 'Hoek (L-vorm, open)' },
        { value: 'none', label: 'Geen' },
      ],
      help: 'Leg de pasmal op het papier en houd hem op zijn plaats; druk elke kleur erin. Kader: het nauwkeurigst. Hoek: duw het blok tegen beide kanten.',
    },
    { type: 'number', key: 'jigClear', label: 'Speling in de pasmal', min: 0.1, max: 0.6, step: 0.05, unit: 'mm', default: 0.25, scale: false, show: (p) => !is('jig', 'none')(p) },
    { type: 'bool', key: 'windows', label: 'Kijkvensters in het kader', default: true, show: is('jig', 'frame'), help: 'Uitsparingen in de wanden: je ziet het papier en pakt het blok makkelijker.' },
    { type: 'bool', key: 'regMarks', label: 'Paskruisjes meedrukken', default: false, show: multiDesign, help: 'Elke kleur drukt dezelfde kleine kruisjes in de hoeken: liggen ze op elkaar, dan klopt de registratie.' },
  ],
  presets: [
    { name: 'Bloem in 3 kleuren', values: { design: 'bloem', size: 50, colorMode: 'layers', trap: 0.2, handle: 'knob', jig: 'frame' } },
    { name: 'Monogram (één kleur)', values: { design: 'monogram', text: 'JV', font: 'bundled:cinzel', size: 40, colorMode: 'single', handle: 'knob', jig: 'none', margin: 3 } },
    { name: 'Lauwerkrans met naam', values: { design: 'krans', size: 45, text: 'Ex libris', textH: 5, font: 'bundled:montserrat', colorMode: 'single', handle: 'grip', jig: 'none' } },
    { name: 'Bloem met TPU-plaat', values: { design: 'bloem', size: 60, colorMode: 'layers', face: 'tpu', handle: 'grip', jig: 'corner', regMarks: true } },
    { name: 'Tekststempel', values: { design: 'tekst', text: 'Goed gedaan!', textH: 9, font: 'bundled:fredoka', colorMode: 'single', handle: 'grip', jig: 'none', margin: 3 } },
  ],
  randomize: () => {
    const designs = ['bloem', 'krans', 'monogram'];
    const design = designs[Math.floor(Math.random() * designs.length)];
    return {
      design,
      size: 30 + Math.round(Math.random() * 40),
      reliefH: 1.5 + Math.round(Math.random() * 10) / 10,
      handle: Math.random() < 0.5 ? 'knob' : 'grip',
      textColor: INK_COLORS[Math.floor(Math.random() * INK_COLORS.length)].value,
      text: design === 'monogram' ? ['AB', 'JV', 'MK', 'SL'][Math.floor(Math.random() * 4)] : '',
    };
  },
  assets: artAssets,
  build: buildStamps,
};

/** Small registration crosses, in the two corners top-left and bottom-right. */
function crossMarks(M: ManifoldToplevel, w: number, h: number, gap: number): CrossSection {
  const arm = 2.4;
  const line = 0.8;
  const one = (x: number, y: number) => M.CrossSection.union([M.CrossSection.square([arm * 2, line], true), M.CrossSection.square([line, arm * 2], true)]).translate([x, y]);
  return M.CrossSection.union([one(-w / 2 - gap - arm, h / 2 + gap + arm), one(w / 2 + gap + arm, -h / 2 - gap - arm)]);
}

interface HandleSpec {
  solid: Manifold;
  /** height of the handle's flat foot (the face that sits on the block) */
  footZ: number;
}

/** The peg that keys the handle into its socket: a rounded rectangle with a V-groove on +y. */
function pegShape(M: ManifoldToplevel, sx: number, sy: number, grow: number): CrossSection {
  const rect = roundedRect(M, sx + 2 * grow, sy + 2 * grow, 1.5 + grow);
  const v = 1.6 - grow;
  const wedge = keep(new M.CrossSection([[[-v, sy / 2 + grow + 0.01], [0, sy / 2 + grow - 1.6 - grow * 0.4], [v, sy / 2 + grow + 0.01]]]));
  return rect.subtract(wedge);
}

/**
 * A handle printed upside down: its top on the bed, narrowing at 45° to a
 * waist, widening at 45° to the foot, peg on top. A knob is turned (revolved);
 * a grip is made of convex hulls of its footprint inset at each level.
 */
function buildHandle(M: ManifoldToplevel, kind: 'knob' | 'grip', fw: number, fd: number, height: number, peg: { sx: number; sy: number; h: number }): HandleSpec {
  const round = kind === 'knob';
  const footInset = 2;
  const waistInset = Math.min(fw, fd) / 2 - Math.max(peg.sx, peg.sy) / 2 - 1;
  const waist = Math.max(footInset + 1.5, Math.min(waistInset, Math.min(fw, fd) * 0.28));
  const cap = 4;
  const footH = 2;
  const neck = Math.max(2, height - cap - waist - (waist - footInset) - footH - 0.6);
  // (z, inset) profile from the bed up; slopes stay at 45°
  const prof: [number, number][] = [
    [0, 0.6],
    [0.6, 0],
    [cap, 0],
    [cap + waist, waist],
    [cap + waist + neck, waist],
    [cap + waist + neck + (waist - footInset), footInset],
    [cap + waist + neck + (waist - footInset) + footH, footInset],
  ];
  const ring = (inset: number, z: number): Vec3[] => {
    const pts = roundedRectPoints(fw - 2 * inset, fd - 2 * inset, Math.max(1, fd / 2 - 2 - inset), 8);
    return pts.map(([x, y]) => [x, y, z] as Vec3);
  };
  let body: Manifold;
  if (round) {
    // exact solid of revolution
    const r = fw / 2;
    const outline: Vec2[] = [[0, 0], ...prof.map(([z, inset]): Vec2 => [r - inset, z]), [0, prof[prof.length - 1][0]]];
    body = keep(new M.CrossSection([outline])).revolve(96);
  } else {
    const pieces: Manifold[] = [];
    for (let i = 0; i < prof.length - 1; i++) {
      const [z0, a] = prof[i];
      const [z1, b] = prof[i + 1];
      if (z1 - z0 < 1e-6) continue;
      // overlap the next piece by continuing this slope a little, so no ledge faces down
      const ext = i < prof.length - 2 ? 0.01 : 0;
      pieces.push(M.Manifold.hull([...ring(a, z0), ...ring(b + ((b - a) / (z1 - z0)) * ext, z1 + ext)]));
    }
    body = M.Manifold.union(pieces);
  }
  const footZ = prof[prof.length - 1][0];
  let solid = body;
  // index groove on the +y side of the top: shows which way is up on the paper
  const ry = round ? fw / 2 : fd / 2;
  const groove = keep(new M.CrossSection([[[-1.4, ry + 0.5], [0, ry - 1.4], [1.4, ry + 0.5]]])).extrude(cap + 1.6).translate([0, 0, -0.005]);
  solid = solid.subtract(groove);
  // the peg, with a chamfered tip
  const p0 = pegShape(M, peg.sx, peg.sy, 0);
  const pegSolid = M.Manifold.union([p0.extrude(peg.h - 0.4 + 0.01).translate([0, 0, footZ - 0.01]), pegShape(M, peg.sx, peg.sy, -0.4).extrude(0.41).translate([0, 0, footZ + peg.h - 0.41])]);
  return { solid: solid.add(pegSolid), footZ };
}

function buildStamps(p: Params, { M, printer, assets }: Parameters<ToolDef['build']>[1]): BuildOutput {
  const design = str(p, 'design');
  const multi = multiDesign(p);
  const knockout = p.knockout === undefined ? true : bool(p, 'knockout');
  const art = buildArtwork(M, p, assets, { multi, knockout, maxLayers: 6 });
  const warnings = [...art.warnings];
  const tips: string[] = [];
  const reliefH = num(p, 'reliefH');
  const blockT = num(p, 'blockT');
  const margin = num(p, 'margin');
  const roundR = num(p, 'round');
  const tpu = str(p, 'face') === 'tpu';
  const handle = str(p, 'handle') as 'knob' | 'grip' | 'none';
  const jig = str(p, 'jig');
  const clr = num(p, 'jigClear');
  const trap = multi ? num(p, 'trap') : 0;
  const regMarks = multi && bool(p, 'regMarks') && art.layers.length > 1;

  // --- layers: trap, rounding, checks
  let layers: ArtLayer[] = art.layers.map((l) => ({ ...l }));
  if (trap > 0 && layers.length > 1) {
    layers = layers.map((l, i) => {
      const others = M.CrossSection.union(layers.filter((_, j) => j !== i).map((o) => o.cs));
      return { color: l.color, cs: l.cs.add(grow(l.cs, trap).intersect(others)) };
    });
  }
  const names = layers.map((l, i) => (layers.length > 1 ? `${i + 1} (${colorName(l.color)})` : ''));
  const label = (i: number) => (layers.length > 1 ? ` ${names[i]}` : '');
  for (let i = 0; i < layers.length; i++) {
    const thin = thinArea(layers[i].cs, MIN_LINE);
    if (thin > 0) warnings.push(`Stempel${label(i)}: delen smaller dan ${String(MIN_LINE).replace('.', ',')} mm (${thin.toFixed(1)} mm²) breken makkelijk af en drukken slecht. Maak het ontwerp groter of de lijnen dikker.`);
    const gaps = narrowGapArea(layers[i].cs, 0.6);
    if (gaps > 0) warnings.push(`Stempel${label(i)}: openingen smaller dan 0,6 mm lopen vol met inkt (${gaps.toFixed(1)} mm²).`);
  }
  const accuracy = jig === 'none' ? 0.6 : 2 * clr;
  if (layers.length > 1) {
    for (let i = 0; i < layers.length; i++)
      for (let j = i + 1; j < layers.length; j++) {
        const over = layers[i].cs.intersect(layers[j].cs).area();
        if (over > 0.5 && trap === 0) warnings.push(`Kleur ${names[j]} drukt over kleur ${names[i]} heen (${over.toFixed(0)} mm² overdruk): de inkt mengt daar.`);
        else if (trap === 0) {
          const near = grow(layers[i].cs, accuracy).intersect(layers[j].cs).area();
          if (near > 0.5) warnings.push(`Kleur ${names[i]} en ${names[j]} liggen minder dan ${accuracy.toFixed(1).replace('.', ',')} mm van elkaar: een kleine verschuiving geeft een wit randje of overlap. Zet 'Overlap tussen kleuren' op 0,2–0,3 mm.`);
        }
      }
    if (trap > 0) tips.push(`De kleuren overlappen ${String(trap).replace('.', ',')} mm (trap): op die randjes komt inkt over inkt.`);
  }
  if (roundR > 0) layers = layers.map((l) => ({ color: l.color, cs: grow(grow(l.cs, -roundR), roundR) }));
  layers = layers.filter((l) => !l.cs.isEmpty());
  if (!layers.length) throw new UserError('Na het afronden blijft er niets van het ontwerp over: maak het groter of zet "Scherpe punten afronden" lager.');
  const marks = regMarks ? crossMarks(M, art.width, art.height, 1.2) : null;
  if (marks) layers = layers.map((l) => ({ color: l.color, cs: l.cs.add(marks) }));

  // --- the block, identical for every colour
  let w = art.width;
  let h = art.height;
  if (marks) {
    const b = M.CrossSection.union([art.all, marks]).bounds();
    w = 2 * Math.max(-b.min[0], b.max[0]);
    h = 2 * Math.max(-b.min[1], b.max[1]);
  }
  const bw = Math.max(22, w + 2 * margin + 2 * reliefH);
  const bh = Math.max(22, h + 2 * margin + 2 * reliefH);
  const u = usable(printer);
  const fw = bw + (jig === 'none' ? 0 : 2 * (clr + 4));
  const fh = bh + (jig === 'none' ? 0 : 2 * (clr + 4));
  if (!fitsOn(printer, [fw, fh, 10])) throw new UserError(`De stempel is te groot voor deze printer (${fw.toFixed(0)} × ${fh.toFixed(0)} × 10 mm, plaat ${u.x} × ${u.y} mm). Maak het ontwerp kleiner.`);
  const notch = keep(new M.CrossSection([[[-2.6, bh / 2 + 0.01], [0, bh / 2 - 2.2], [2.6, bh / 2 + 0.01]]]));
  const outline = roundedRect(M, bw, bh, 3).subtract(notch);

  // handle socket in the back (bed side), with a 45° roof
  const knobD = num(p, 'knobD');
  const handleH = num(p, 'handleH');
  const gripW = Math.min(bh - 4, 22);
  const gripL = Math.min(bw - 4, Math.max(36, bw * 0.75));
  const peg = handle === 'knob' ? { sx: Math.min(12, knobD - 10), sy: Math.min(10, knobD - 12), h: 0 } : { sx: Math.min(gripL - 12, 34), sy: Math.min(8, gripW - 10), h: 0 };
  // a little steeper than 45° so the facets of the hull stay printable
  const roof = ((Math.min(peg.sx, peg.sy) + 2 * PEG_CLEAR) / 2) * 1.15;
  const socketD = Math.max(2.4, Math.min(6, blockT - 1.4 - roof - (tpu ? TPU_POCKET : 0)));
  peg.h = socketD - 0.4;
  let block = outline.extrude(blockT);
  if (handle !== 'none') {
    if (peg.sx + 2 > bw - 6 || peg.sy + 2 > bh - 6) throw new UserError('Het blok is te klein voor dit handvat: maak het ontwerp groter of kies "Geen".');
    const sock = pegShape(M, peg.sx, peg.sy, PEG_CLEAR).extrude(socketD + 0.01).translate([0, 0, -0.01]);
    const base = roundedRectPoints(peg.sx + 2 * PEG_CLEAR, peg.sy + 2 * PEG_CLEAR, 1.5 + PEG_CLEAR, 6);
    // a ridge along the longer side: every roof face leans at (just over) 45°
    const top = roundedRectPoints(Math.max(0.02, peg.sx - peg.sy + 0.02), Math.max(0.02, peg.sy - peg.sx + 0.02), 0, 1);
    const roofSolid = M.Manifold.hull([...base.map(([x, y]) => [x, y, socketD] as Vec3), ...top.map(([x, y]) => [x, y, socketD + roof] as Vec3)]);
    block = block.subtract(sock.add(roofSolid));
  }

  // relief area: the flare must stay on the block
  const sheetOutline = roundedRect(M, bw - 4, bh - 4, 2);
  const pocket = sheetOutline.offset(0.2, 'Round');
  const faceBase = tpu ? TPU_SHEET : blockT;
  const reliefOn = (face: CrossSection, z0: number, inner: CrossSection) => {
    const flareTop = reliefH - FACE_STRAIGHT;
    return stackSlabs(M, z0 - 0.02, z0 + reliefH, (z) => {
      const flare = Math.max(0, flareTop - (z - z0));
      return (flare > 0.01 ? grow(face, flare) : face).intersect(inner);
    });
  };

  const parts: PartOut[] = [];
  const scene: SceneItem[] = [];
  const blockIdx: number[] = [];
  const sheetIdx: number[] = [];
  const material = 'pla-basic';
  layers.forEach((l, i) => {
    // mirrored: the stamp prints the drawing the right way round
    const face = l.cs.mirror([1, 0]);
    let solid: Manifold;
    if (tpu) {
      solid = block.subtract(pocket.extrude(TPU_POCKET + 0.01).translate([0, 0, blockT - TPU_POCKET]));
      const sheet = sheetOutline.extrude(TPU_SHEET);
      const relief = reliefOn(face, faceBase, sheetOutline.offset(-0.4, 'Round'));
      sheetIdx.push(parts.length + 1);
      parts.push({ name: `Stempel${label(i)}`, solid, color: l.color, material, select: `layer:${i}` });
      // (no colour hint: TPU comes in few colours, the name says which ink it is for)
      parts.push({ name: `Stempelplaat TPU${label(i)}`, solid: relief ? sheet.add(relief) : sheet, material: 'tpu-95a-hf', purpose: 'flexible', select: `layer:${i}` });
      blockIdx.push(parts.length - 2);
    } else {
      const relief = reliefOn(face, blockT, outline.offset(-0.6, 'Round'));
      solid = relief ? block.add(relief) : block;
      blockIdx.push(parts.length);
      parts.push({ name: `Stempel${label(i)}`, solid, color: l.color, material, select: `layer:${i}` });
    }
  });

  let handleIdx = -1;
  let handleSpec: HandleSpec | null = null;
  if (handle !== 'none') {
    handleSpec = handle === 'knob' ? buildHandle(M, 'knob', knobD, knobD, handleH, peg) : buildHandle(M, 'grip', gripL, gripW, handleH, peg);
    handleIdx = parts.length;
    parts.push({ name: 'Handvat', solid: handleSpec.solid, quantity: layers.length, material: 'pla-basic', select: 'handle' });
  }

  // --- registration jig
  let jigIdx = -1;
  const jigH = Math.max(5, Math.min(reliefH + blockT * 0.6, 14));
  if (jig !== 'none') {
    const inner = outline.offset(clr, 'Round');
    const outer = roundedRect(M, fw, fh, 4);
    let frame = outer.subtract(inner).extrude(jigH);
    // centre marks on the outside, to line the jig up with pencil marks
    const mark = (x: number, y: number, rot: number) => keep(new M.CrossSection([[[-1.2, 0.01], [0, -1.4], [1.2, 0.01]]])).rotate(rot).translate([x, y]).extrude(jigH + 0.02).translate([0, 0, -0.01]);
    frame = frame.subtract(M.Manifold.union([mark(0, -fh / 2, 180), mark(-fw / 2, 0, 90), mark(fw / 2, 0, -90)]));
    if (jig === 'corner') {
      // keep the +y wall (with the key rib) and the -x wall
      const keepY = M.CrossSection.square([fw - 4 - clr, 11 + clr], false).translate([-fw / 2 - 1, fh / 2 - 10 - clr]);
      const keepX = M.CrossSection.square([10 + clr, fh - 4 - clr], false).translate([-fw / 2 - 1, -fh / 2 + 5 + clr]);
      frame = frame.intersect(M.CrossSection.union([keepY, keepX]).extrude(jigH + 1).translate([0, 0, -0.5]));
    } else if (bool(p, 'windows')) {
      const win = (cx: number, cy: number, sx: number, sy: number) => M.Manifold.cube([sx, sy, jigH], false).translate([cx - sx / 2, cy - sy / 2, 2.5]);
      const wy = 4 + clr + 2;
      frame = frame.subtract(M.Manifold.union([win(0, -fh / 2, bw * 0.4, wy * 2), win(-fw / 2, 0, wy * 2, bh * 0.4), win(fw / 2, 0, wy * 2, bh * 0.4)]));
    }
    jigIdx = parts.length;
    parts.push({ name: jig === 'corner' ? 'Pashoek' : 'Pasmal (kader)', solid: frame, material: 'pla-basic', select: 'jig' });
  }

  // --- assembled view: paper with the printed result, the jig, the stamps beside it
  const paperW = fw + 30;
  const paperH = fh + 30;
  scene.push({ kind: 'box', size: [paperW, paperH, 0.3], position: [-paperW / 2, -paperH / 2, -0.3], color: '#f7f5ef', material: 'solid', label: 'Papier' });
  layers.forEach((l, i) => {
    const ink = l.cs.extrude(0.05).translate([0, 0, 0.01 + i * 0.01]);
    scene.push({ kind: 'mesh', mesh: meshOf(ink), color: l.color, material: 'solid', label: `Afdruk${label(i)}` });
  });
  if (jigIdx >= 0) scene.push({ kind: 'part', part: jigIdx, matrix: translation(0, 0, 0) });
  const stampH = (tpu ? blockT - TPU_POCKET + TPU_SHEET : blockT) + reliefH;
  // turned over about the y axis: the face down on the table, the back (and handle) up
  const flip = rotY(180);
  // the stamps stand in a row behind the paper, ready to use
  const pitch = Math.max(bw, handle === 'knob' ? knobD : 0) + 10;
  const rowY = paperH / 2 + 10 + Math.max(bh, handle === 'knob' ? knobD : 0) / 2;
  blockIdx.forEach((bi, i) => {
    const x0 = (i - (blockIdx.length - 1) / 2) * pitch;
    const up = mul(translation(x0, rowY, stampH), flip);
    scene.push({ kind: 'part', part: bi, matrix: up });
    if (tpu) scene.push({ kind: 'part', part: sheetIdx[i], matrix: mul(translation(x0, rowY, stampH - (blockT - TPU_POCKET)), flip) });
    if (handleIdx >= 0 && handleSpec) scene.push({ kind: 'part', part: handleIdx, matrix: mul(translation(x0, rowY, stampH + handleSpec.footZ), flip) });
  });

  // --- info
  const rows: (string | number)[][] = layers.map((l, i) => [layers.length > 1 ? `${i + 1}` : '1', colorName(l.color), l.color, l.cs.area().toFixed(0)]);
  tips.push(
    'Het reliëf is gespiegeld: met het blok omgedraaid (om de lange as) drukt het de tekening goed leesbaar af. De inkeping in de rand wijst naar de bovenkant van de afdruk.',
    tpu ? 'Print de stempelplaat in TPU (95A), het blok en het handvat in PLA of PETG. Lijm de plaat in de uitsparing (secondelijm of dubbelzijdig tape).' : 'Print het blok met de achterkant op het bed: het stempelvlak wordt dan de gladde bovenkant. Strijken (ironing) maakt het vlak nog egaler.',
    'Het reliëf loopt onder 45° breder uit naar het blok, zodat fijne lijnen niet afbreken en zonder support printen.',
  );
  if (handle !== 'none') tips.push('Het handvat print ondersteboven (bovenkant op het bed) en klikt met de pen in het blok; het groefje in de bovenkant wijst net als de inkeping naar boven. Een druppel lijm zet hem vast.');
  if (jig !== 'none' && layers.length > 1) tips.push('Meerdere kleuren: leg de pasmal op het papier (eventueel met tape vast), druk kleur 1 erin, laat de pasmal liggen en druk de volgende kleuren. Begin met de lichtste kleur.');
  if (jig !== 'none') tips.push(`De stempel valt met ${String(clr).replace('.', ',')} mm speling per kant in de pasmal: de kleuren vallen tot ±${String(clr).replace('.', ',')} mm nauwkeurig op elkaar.`);
  if (design === 'lagen') tips.push('Losse SVG per kleur: exporteer elke kleur van hetzelfde tekenvel, dan blijven ze uitgelijnd.');

  return {
    parts,
    scene,
    warnings,
    tips,
    info: [
      { kind: 'table', title: layers.length > 1 ? 'Stempels per kleur' : 'Stempel', headers: ['Stempel', 'Kleur', 'Hex', 'Oppervlak (mm²)'], rows },
      {
        kind: 'kv',
        title: 'Maten',
        rows: [
          ['Ontwerp', `${art.width.toFixed(1)} × ${art.height.toFixed(1)} mm`],
          ['Blok', `${bw.toFixed(1)} × ${bh.toFixed(1)} × ${blockT} mm`],
          ['Reliëf', `${reliefH} mm (bovenste ${FACE_STRAIGHT} mm recht, daaronder 45°)`],
          ...(jig !== 'none' ? ([['Pasmal', `${fw.toFixed(1)} × ${fh.toFixed(1)} × ${jigH.toFixed(1)} mm`]] as [string, string][]) : []),
          ['Leesrichting', 'Stempelvlak gespiegeld; de afdruk leest goed'],
        ],
      },
    ],
    defaultView: 'assembly',
  };
}
