import type { CrossSection, Manifold, ManifoldToplevel, Vec2 } from 'manifold-3d';
import { FONT_OPTIONS } from '../core/fonts';
import { keep } from '../core/registry';
import { UserError, num, str, type AssetRef, type AssetStore, type ParamDef, type Params, type ShapeAsset, type ShapePathAsset } from '../core/types';
import { missingChars, sizeForHeight, textCross } from './text';

/*
 * Flat artwork for stamps and embossing dies: built-in sample drawings, an
 * uploaded SVG (one layer per colour), separate SVG uploads per colour, and
 * text in one of the bundled fonts. Everything comes out as 2D cross-sections
 * in millimetres, centred on the origin, y up, *as it should read on paper*;
 * the tools mirror it where needed.
 */

export interface ArtLayer {
  /** '#rrggbb' */
  color: string;
  cs: CrossSection;
}

export interface Artwork {
  /** One entry per colour, in paint order (first painted first). */
  layers: ArtLayer[];
  /** Union of every layer. */
  all: CrossSection;
  width: number;
  height: number;
  warnings: string[];
}

type P = [number, number];

// ---------------------------------------------------------------------------
// Ink colours offered for text and separate layer uploads

// (matched to real filament colours, so a stamp block can be printed in its ink colour)
export const INK_COLORS = [
  { value: '#1d1d1f', label: 'Zwart' },
  { value: '#c12e1f', label: 'Rood' },
  { value: '#f55a74', label: 'Roze' },
  { value: '#ff6a13', label: 'Oranje' },
  { value: '#fec600', label: 'Geel' },
  { value: '#00ae42', label: 'Groen' },
  { value: '#0086d6', label: 'Cyaan' },
  { value: '#0056b8', label: 'Blauw' },
  { value: '#5e43b7', label: 'Paars' },
  { value: '#9d432c', label: 'Bruin' },
]

const COLOR_NAMES: [string, number, number, number][] = [
  ['zwart', 29, 29, 31],
  ['wit', 255, 255, 255],
  ['grijs', 128, 128, 128],
  ['rood', 214, 40, 40],
  ['roze', 230, 57, 113],
  ['oranje', 247, 127, 0],
  ['geel', 244, 194, 13],
  ['groen', 42, 157, 75],
  ['turquoise', 15, 163, 177],
  ['cyaan', 0, 134, 214],
  ['blauw', 29, 78, 216],
  ['paars', 123, 44, 191],
  ['bruin', 127, 79, 36],
];

const rgb = (hex: string): [number, number, number] => {
  const h = /^#?([0-9a-f]{6})$/i.exec(hex.trim())?.[1] ?? '000000';
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
};
const colorDistance = (a: string, b: string) => {
  const [r1, g1, b1] = rgb(a);
  const [r2, g2, b2] = rgb(b);
  return Math.hypot(r1 - r2, g1 - g2, b1 - b2);
};

/** A Dutch name for a colour ('rood', 'groen' …), for part names and messages. */
export function colorName(hex: string): string {
  const [r, g, b] = rgb(hex);
  let best = COLOR_NAMES[0];
  let bd = Infinity;
  for (const c of COLOR_NAMES) {
    const d = Math.hypot(r - c[1], g - c[2], b - c[3]);
    if (d < bd) {
      bd = d;
      best = c;
    }
  }
  return best[0];
}

/** Near-white counts as bare paper: it knocks out what lies under it but is not a colour of its own. */
export const isPaper = (hex: string) => {
  const [r, g, b] = rgb(hex);
  return Math.min(r, g, b) >= 240;
};

// ---------------------------------------------------------------------------
// Built-in sample drawings (unit square around the origin, y up, paint order)

function ellipse(cx: number, cy: number, rx: number, ry: number, rotDeg = 0, n = 40): P[] {
  const a = (rotDeg * Math.PI) / 180;
  const out: P[] = [];
  for (let i = 0; i < n; i++) {
    const t = (i / n) * Math.PI * 2;
    const x = rx * Math.cos(t);
    const y = ry * Math.sin(t);
    out.push([cx + x * Math.cos(a) - y * Math.sin(a), cy + x * Math.sin(a) + y * Math.cos(a)]);
  }
  return out;
}

function star(cx: number, cy: number, r: number, inner: number, points = 5): P[] {
  const out: P[] = [];
  for (let i = 0; i < points * 2; i++) {
    const a = Math.PI / 2 + (i * Math.PI) / points;
    const rr = i % 2 === 0 ? r : r * inner;
    out.push([cx + rr * Math.cos(a), cy + rr * Math.sin(a)]);
  }
  return out;
}

const rect = (x0: number, y0: number, x1: number, y1: number): P[] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];
const reversed = (p: P[]) => [...p].reverse();

const SAMPLES: Record<string, () => ShapePathAsset[]> = {
  // a three-colour flower: green stem and leaves, pink petals, yellow heart
  bloem: () => {
    const head: P = [0, 0.16];
    const petals: P[][] = [];
    for (let i = 0; i < 6; i++) {
      const a = 90 + i * 60;
      const r = (a * Math.PI) / 180;
      petals.push(ellipse(head[0] + 0.17 * Math.cos(r), head[1] + 0.17 * Math.sin(r), 0.14, 0.085, a));
    }
    return [
      { color: '#00ae42', polygons: [rect(-0.028, -0.5, 0.028, 0.1), ellipse(-0.13, -0.24, 0.15, 0.06, -32), ellipse(0.13, -0.3, 0.15, 0.06, 32)] },
      { color: '#f55a74', polygons: petals },
      { color: '#fec600', polygons: [ellipse(head[0], head[1], 0.1, 0.1)] },
    ];
  },
  // a laurel wreath around a star: one colour, good for embossing
  krans: () => {
    const leaves: P[][] = [];
    for (const side of [-1, 1]) {
      for (let i = 0; i < 8; i++) {
        const a = -70 + i * 19;
        const r = (a * Math.PI) / 180;
        const R = 0.4;
        const x = side * R * Math.cos(r);
        const y = R * Math.sin(r);
        // leaves point upwards along the circle, tilted outwards
        const tangent = side > 0 ? a + 90 : 180 - (a + 90);
        leaves.push(ellipse(x + side * 0.035 * Math.cos(r), y + 0.035 * Math.sin(r), 0.075, 0.03, tangent - side * 28, 28));
        leaves.push(ellipse(x - side * 0.035 * Math.cos(r), y - 0.035 * Math.sin(r), 0.07, 0.028, tangent + side * 28, 28));
      }
    }
    return [{ color: '#1d1d1f', polygons: [...leaves, star(0, 0.01, 0.24, 0.45)] }];
  },
  // a double ring for a monogram (the initials are added as text)
  monogram: () => [
    {
      color: '#1d1d1f',
      polygons: [ellipse(0, 0, 0.5, 0.5, 0, 96), reversed(ellipse(0, 0, 0.465, 0.465, 0, 96)), ellipse(0, 0, 0.435, 0.435, 0, 96), reversed(ellipse(0, 0, 0.41, 0.41, 0, 96))],
    },
  ],
};

export function sampleShape(id: string): ShapeAsset {
  const paths = (SAMPLES[id] ?? SAMPLES.bloem)();
  return { name: id, polygons: paths.flatMap((p) => p.polygons), aspect: 1, paths };
}

// ---------------------------------------------------------------------------
// Parameters shared by the stamp and embossing tools

export interface ArtParamOptions {
  /** offer one stamp per colour and separate uploads per colour */
  multi: boolean;
  design: string;
  size: number;
  maxSize: number;
  text?: string;
}

export const LAYER_SLOTS = 4;

const DESIGNS = (multi: boolean) => [
  { value: 'bloem', label: multi ? 'Voorbeeld: bloem (3 kleuren)' : 'Voorbeeld: bloem' },
  { value: 'krans', label: 'Voorbeeld: lauwerkrans met ster' },
  { value: 'monogram', label: 'Monogram (initialen in een ring)' },
  { value: 'svg', label: multi ? 'Eigen SVG (één stempel per kleur)' : 'Eigen SVG uploaden' },
  ...(multi ? [{ value: 'lagen', label: 'Losse SVG per kleur (tot 4)' }] : []),
  { value: 'tekst', label: 'Alleen tekst' },
];

export function artParams(o: ArtParamOptions): ParamDef[] {
  const is = (...v: string[]) => (p: Params) => v.includes(str(p, 'design'));
  const textShown = (p: Params) => str(p, 'design') !== 'monogram' && str(p, 'design') !== 'tekst';
  const hasText = (p: Params) => is('monogram', 'tekst')(p) || String(p.text ?? '').trim() !== '';
  return [
    { type: 'group', label: 'Ontwerp' },
    { type: 'select', key: 'design', label: 'Ontwerp', default: o.design, options: DESIGNS(o.multi) },
    {
      type: 'file', key: 'designFile', label: 'SVG-bestand', asset: 'shape', accept: '.svg,image/svg+xml', default: '', show: is('svg'),
      help: o.multi
        ? 'Gevulde vlakken en lijnen; elke vulkleur wordt een eigen stempel. Wit telt als papier (spaart uit).'
        : 'Gevulde vlakken en lijnen; alle kleuren samen vormen het reliëf. Wit telt als papier (spaart uit).',
    },
    ...(o.multi
      ? Array.from({ length: LAYER_SLOTS }, (_, k): ParamDef[] => [
          { type: 'file', key: `layer${k + 1}File`, label: `Kleur ${k + 1}: SVG`, asset: 'shape', accept: '.svg,image/svg+xml', default: '', show: is('lagen') },
          { type: 'select', key: `layer${k + 1}Color`, label: `Kleur ${k + 1}: inktkleur`, default: INK_COLORS[[5, 2, 4, 7][k]].value, options: INK_COLORS, show: is('lagen') },
        ]).flat()
      : []),
    ...(o.multi
      ? [
          {
            type: 'select', key: 'align', label: 'Uitlijnen', default: 'document', show: is('lagen'),
            options: [
              { value: 'document', label: 'Zoals getekend (zelfde tekenvel)' },
              { value: 'center', label: 'Elk bestand gecentreerd' },
            ],
            help: 'Exporteer alle lagen van hetzelfde tekenvel (zelfde viewBox), dan liggen ze precies op elkaar.',
          } as ParamDef,
        ]
      : []),
    { type: 'number', key: 'size', label: 'Grootte ontwerp', min: 10, max: o.maxSize, step: 1, unit: 'mm', default: o.size, scale: true, help: 'De langste kant van de tekening (zonder tekst).', show: (p) => str(p, 'design') !== 'tekst' },
    {
      type: 'select', key: 'rotate', label: 'Draaien', default: '0',
      options: [
        { value: '0', label: 'Niet' },
        { value: '90', label: '90° linksom' },
        { value: '180', label: '180°' },
        { value: '270', label: '90° rechtsom' },
      ],
    },
    { type: 'group', label: 'Tekst' },
    { type: 'text', key: 'text', label: 'Tekst', default: o.text ?? '', maxLength: 24, placeholder: 'bijv. een naam of datum' },
    { type: 'select', key: 'font', label: 'Lettertype', default: 'bundled:montserrat', options: FONT_OPTIONS, show: hasText },
    { type: 'number', key: 'textH', label: 'Letterhoogte', min: 3, max: 40, step: 0.5, unit: 'mm', default: 6, scale: true, show: (p) => hasText(p) && str(p, 'design') !== 'monogram' },
    {
      type: 'select', key: 'textPos', label: 'Plaats tekst', default: 'below', show: (p) => textShown(p) && hasText(p),
      options: [
        { value: 'below', label: 'Onder het ontwerp' },
        { value: 'above', label: 'Boven het ontwerp' },
        { value: 'over', label: 'Over het ontwerp heen' },
      ],
    },
    ...(o.multi ? [{ type: 'select', key: 'textColor', label: 'Kleur tekst', default: INK_COLORS[0].value, options: INK_COLORS, show: hasText } as ParamDef] : []),
  ];
}

const fontOf = (p: Params) => (p.font ? str(p, 'font') : 'bundled:montserrat');
const textOf = (p: Params) => String(p.text ?? '').trim();

export function artAssets(p: Params): AssetRef[] {
  const design = str(p, 'design');
  const refs: AssetRef[] = [];
  if (design === 'svg' && p.designFile) refs.push({ kind: 'shape', key: str(p, 'designFile') });
  if (design === 'lagen') for (let k = 1; k <= LAYER_SLOTS; k++) if (p[`layer${k}File`]) refs.push({ kind: 'shape', key: str(p, `layer${k}File`) });
  if (design === 'monogram' || design === 'tekst' || textOf(p)) refs.push({ kind: 'font', key: fontOf(p) });
  return refs;
}

// ---------------------------------------------------------------------------
// Building

interface SourcePath {
  color: string;
  polys: P[][];
}

function pathsOf(shape: ShapeAsset): ShapePathAsset[] {
  return shape.paths?.length ? shape.paths : [{ color: '#1d1d1f', polygons: shape.polygons }];
}

const boundsOf = (paths: SourcePath[]) => {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const p of paths)
    for (const poly of p.polys)
      for (const [x, y] of poly) {
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x);
        y1 = Math.max(y1, y);
      }
  return { x0, y0, x1, y1 };
};

/** Combine painted paths into one region per colour: later paths cover earlier ones (knockout), white is paper. */
function mergeColors(paths: { color: string; cs: CrossSection }[], knockout: boolean): ArtLayer[] {
  const layers: ArtLayer[] = [];
  for (const path of paths) {
    if (path.cs.isEmpty()) continue;
    const paper = isPaper(path.color);
    if (knockout || paper) for (const l of layers) if (paper || l.color !== path.color) l.cs = l.cs.subtract(path.cs);
    if (paper) continue;
    // colours that only differ by anti-aliasing or rounding become one
    const same = layers.find((l) => colorDistance(l.color, path.color) < 48);
    if (same) same.cs = same.cs.add(path.cs);
    else layers.push({ color: path.color, cs: path.cs });
  }
  return layers.filter((l) => l.cs.area() > 0.05);
}

export interface BuildArtOptions {
  /** keep colours apart (one layer per colour); false = everything is one layer */
  multi: boolean;
  /** later colours cut away what they cover (default true) */
  knockout?: boolean;
  /** most layers allowed */
  maxLayers?: number;
}

/** The artwork of the parameters in mm, centred on the origin, reading as on paper. */
export function buildArtwork(M: ManifoldToplevel, p: Params, assets: AssetStore, opts: BuildArtOptions): Artwork {
  const warnings: string[] = [];
  let design = str(p, 'design');
  const size = num(p, 'size');
  const text = textOf(p);
  const sources: SourcePath[] = [];

  if (design === 'svg' && !p.designFile) {
    warnings.push('Nog geen SVG-bestand gekozen: het voorbeeld (bloem) wordt getoond.');
    design = 'bloem';
  }
  if (design === 'lagen') {
    const align = p.align ? str(p, 'align') : 'document';
    for (let k = 1; k <= LAYER_SLOTS; k++) {
      const key = p[`layer${k}File`];
      if (!key) continue;
      const shape = assets.shape(String(key));
      const o = shape.origin;
      // back to the drawing's own coordinates, so files from one artboard stay registered
      const map = align === 'document' && o ? (q: P): P => [q[0] / o.scale + o.cx, q[1] / o.scale + o.cy] : (q: P): P => q;
      const color = p[`layer${k}Color`] ? str(p, `layer${k}Color`) : INK_COLORS[k].value;
      for (const path of pathsOf(shape)) if (!isPaper(path.color)) sources.push({ color, polys: path.polygons.map((poly) => poly.map(map)) });
    }
    if (!sources.length) {
      warnings.push('Nog geen SVG-bestanden per kleur gekozen: het voorbeeld (bloem) wordt getoond.');
      design = 'bloem';
    } else if (align === 'document' && [1, 2, 3, 4].some((k) => p[`layer${k}File`] && !assets.shape(str(p, `layer${k}File`)).origin)) {
      warnings.push('Upload de SVG-bestanden opnieuw om ze zoals getekend uit te lijnen (oudere uploads worden gecentreerd).');
    }
  }
  if (design === 'svg') sources.push(...pathsOf(assets.shape(str(p, 'designFile'))).map((x) => ({ color: x.color, polys: x.polygons })));
  else if (design !== 'lagen' && design !== 'tekst') sources.push(...pathsOf(sampleShape(design)).map((x) => ({ color: x.color, polys: x.polygons })));

  const rot = Number(p.rotate ?? 0) || 0;
  let paths: { color: string; cs: CrossSection }[] = [];
  if (sources.length) {
    const b = boundsOf(sources);
    const w = b.x1 - b.x0;
    const h = b.y1 - b.y0;
    if (!(w > 0 && h > 0)) throw new UserError('De tekening heeft geen afmetingen.');
    const s = size / Math.max(w, h);
    const cx = (b.x0 + b.x1) / 2;
    const cy = (b.y0 + b.y1) / 2;
    paths = sources.map((src) => ({
      color: src.color,
      cs: keep(new M.CrossSection(src.polys.map((poly) => poly.map(([x, y]) => [(x - cx) * s, (y - cy) * s] as Vec2)), 'NonZero')),
    }));
  }

  // text (or the initials of a monogram)
  if (design === 'tekst' || design === 'monogram' || text) {
    const t = text || (design === 'monogram' ? 'AB' : '');
    if (!t) throw new UserError('Typ een tekst (of kies een ander ontwerp).');
    const font = assets.font(fontOf(p));
    const missing = missingChars(font, t);
    if (missing.length) warnings.push(`Het lettertype heeft geen teken voor: ${missing.join(' ')}`);
    const h = design === 'monogram' ? size * 0.36 : num(p, 'textH');
    let cs = textCross(M, font, t, sizeForHeight(font, h));
    if (cs.isEmpty()) throw new UserError('De tekst bevat geen tekens die het lettertype kent.');
    const tb = cs.bounds();
    if (design === 'monogram') {
      // the initials stay inside the ring
      const fit = Math.min(1, (size * 0.66) / (tb.max[0] - tb.min[0]), (size * 0.5) / (tb.max[1] - tb.min[1]));
      if (fit < 1) cs = cs.scale(fit);
    } else if (paths.length && str(p, 'textPos') !== 'over') {
      const all = M.CrossSection.union(paths.map((q) => q.cs)).bounds();
      const gap = Math.max(1.5, h * 0.35);
      const th = tb.max[1] - tb.min[1];
      cs = cs.translate([0, str(p, 'textPos') === 'above' ? all.max[1] + gap + th / 2 : all.min[1] - gap - th / 2]);
    }
    const color = opts.multi && p.textColor ? str(p, 'textColor') : paths[0]?.color ?? '#1d1d1f';
    paths.push({ color, cs });
  }
  if (!paths.length) throw new UserError('Er is niets om te maken: kies een ontwerp of typ een tekst.');

  let layers = mergeColors(paths, opts.knockout ?? true);
  if (!layers.length) throw new UserError('Het ontwerp is helemaal wit (papier): er blijft niets over om te drukken.');
  if (!opts.multi) layers = [{ color: layers[0].color, cs: M.CrossSection.union(layers.map((l) => l.cs)) }];
  const max = opts.maxLayers ?? 6;
  if (layers.length > max) {
    // fold the smallest colours into the nearest remaining colour
    const byArea = [...layers].sort((a, b) => b.cs.area() - a.cs.area());
    const keepL = byArea.slice(0, max);
    for (const extra of byArea.slice(max)) {
      const near = keepL.reduce((best, l) => (colorDistance(l.color, extra.color) < colorDistance(best.color, extra.color) ? l : best), keepL[0]);
      near.cs = near.cs.add(extra.cs);
    }
    warnings.push(`Het ontwerp heeft ${layers.length} kleuren; de kleinste zijn samengevoegd tot ${max} stempels.`);
    layers = layers.filter((l) => keepL.includes(l));
  }
  // turn the whole artwork (text included), then centre it
  if (rot) layers = layers.map((l) => ({ color: l.color, cs: l.cs.rotate(rot) }));
  let all = M.CrossSection.union(layers.map((l) => l.cs));
  const b = all.bounds();
  const c: Vec2 = [-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2];
  layers = layers.map((l) => ({ color: l.color, cs: l.cs.translate(c).simplify(0.01) }));
  all = all.translate(c).simplify(0.01);
  return { layers, all, width: b.max[0] - b.min[0], height: b.max[1] - b.min[1], warnings };
}

// ---------------------------------------------------------------------------
// Printability checks

/**
 * Round offset with a modest number of arc segments, then simplified: fonts and
 * SVG curves have many points, and every extra vertex slows down extrusion.
 */
export function grow(cs: CrossSection, d: number): CrossSection {
  if (Math.abs(d) < 1e-6) return cs;
  return cs.offset(d, 'Round', 2, 16).simplify(0.01);
}

/** Total area (mm²) of the pieces of `cs` narrower than `w` (thin lines, not just sharp corners). */
export function thinArea(cs: CrossSection, w: number, minPiece = 0.25): number {
  if (cs.isEmpty() || w <= 0) return 0;
  const opened = grow(grow(cs, -w / 2), w / 2);
  const lost = cs.subtract(opened);
  return lost.decompose().reduce((s, piece) => {
    const a = piece.area();
    return a > minPiece ? s + a : s;
  }, 0);
}

/** Total area (mm²) of the gaps between parts of `cs` narrower than `g` (they fill up). */
export function narrowGapArea(cs: CrossSection, g: number, minPiece = 0.25): number {
  if (cs.isEmpty() || g <= 0) return 0;
  const closed = grow(grow(cs, g / 2), -g / 2);
  const filled = closed.subtract(cs);
  return filled.decompose().reduce((s, piece) => {
    const a = piece.area();
    return a > minPiece ? s + a : s;
  }, 0);
}

/** Display mesh of a solid (for scene items). */
export function meshOf(m: Manifold) {
  const mesh = m.getMesh();
  const n = mesh.numProp;
  const vp = mesh.vertProperties;
  const count = vp.length / n;
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    positions[i * 3] = vp[i * n];
    positions[i * 3 + 1] = vp[i * n + 1];
    positions[i * 3 + 2] = vp[i * n + 2];
  }
  return { positions, indices: new Uint32Array(mesh.triVerts) };
}

/**
 * Stack of 0.2 mm (or thinner) slabs between z0 and z1 whose outline at each
 * height comes from `outline(t)` (t = 0 at z0 … 1 at z1, sampled mid-slab):
 * exactly what the printer makes of a sloped or rounded wall.
 */
export function stackSlabs(M: ManifoldToplevel, z0: number, z1: number, outline: (z: number) => CrossSection | null, step = 0.2): Manifold | null {
  const n = Math.max(1, Math.ceil((z1 - z0) / step - 1e-6));
  const dz = (z1 - z0) / n;
  const out: Manifold[] = [];
  for (let i = 0; i < n; i++) {
    const za = z0 + i * dz;
    const cs = outline(za + dz / 2);
    if (!cs || cs.isEmpty()) continue;
    out.push(cs.extrude(dz + (i < n - 1 ? 0.01 : 0)).translate([0, 0, za]));
  }
  if (!out.length) return null;
  return out.length === 1 ? out[0] : M.Manifold.union(out);
}
