import type { Manifold, ManifoldToplevel, Vec2 } from 'manifold-3d';
import type { Font } from 'opentype.js';
import { FONT_OPTIONS, fontKey } from '../core/fonts';
import { fitsOn } from '../core/printer';
import { keep } from '../core/registry';
import { UserError, num, str, type AssetRef, type BuildOutput, type InfoBlock, type Params, type PartOut, type SceneItem, type ToolDef } from '../core/types';
import { grow, thinArea } from '../geom/artwork';
import { boxOf, fieldMax, heightOfU, puffSolid, seamedField, solvePuff, type FieldBox, type Grid2, type PuffProfile, type SeamFamily, type SeamSpec } from '../geom/puffy';
import { missingChars, sizeForHeight, textPolygons } from '../geom/text';

/*
 * Puffy names: every letter inflated like a balloon or a puffer jacket, with a
 * flat back for the print bed. See geom/puffy.ts for the inflation itself.
 *
 * Letters are laid out by their real outlines (optical spacing): the gap
 * between two letters is the smallest distance between their shapes. Separate
 * letters keep at least MIN_GAP apart, so their puffs can never touch; joined
 * letters overlap and inflate as one piece per word.
 */

const MIN_GAP = 0.6;
const DEFAULT_FONT = 'bundled:fredoka';

type Quality = 'draft' | 'normal' | 'fine';
const BUDGET: Record<Quality, number> = { draft: 0.5e6, normal: 1.4e6, fine: 3.2e6 };
const MIN_EDGE: Record<Quality, number> = { draft: 0.8, normal: 0.45, fine: 0.3 };
const GRID: Record<Quality, number> = { draft: 0.5, normal: 0.3, fine: 0.22 };
const MAX_SAMPLES = 3.5e6;

// real filament colours (PLA Basic, pastels in PLA Matte), so the suggestion matches exactly
const COLORS = [
  { value: '#e8afcf', label: 'Sakura-roze (mat)', line: 'pla-matte' },
  { value: '#a3d8e1', label: 'IJsblauw (mat)', line: 'pla-matte' },
  { value: '#f7d959', label: 'Citroengeel (mat)', line: 'pla-matte' },
  { value: '#c2e189', label: 'Appelgroen (mat)', line: 'pla-matte' },
  { value: '#ae96d4', label: 'Lilapaars (mat)', line: 'pla-matte' },
  { value: '#f99963', label: 'Mandarijnoranje (mat)', line: 'pla-matte' },
  { value: '#f55a74', label: 'Roze', line: 'pla-basic' },
  { value: '#c12e1f', label: 'Rood', line: 'pla-basic' },
  { value: '#ff6a13', label: 'Oranje', line: 'pla-basic' },
  { value: '#fec600', label: 'Zonnebloemgeel', line: 'pla-basic' },
  { value: '#00ae42', label: 'Bamboegroen', line: 'pla-basic' },
  { value: '#0086d6', label: 'Cyaan', line: 'pla-basic' },
  { value: '#0056b8', label: 'Kobaltblauw', line: 'pla-basic' },
  { value: '#5e43b7', label: 'Paars', line: 'pla-basic' },
  { value: '#ec008c', label: 'Magenta', line: 'pla-basic' },
  { value: '#ffffff', label: 'Jadewit', line: 'pla-basic' },
  { value: '#d1d3d5', label: 'Lichtgrijs', line: 'pla-basic' },
  { value: '#545454', label: 'Donkergrijs', line: 'pla-basic' },
  { value: '#000000', label: 'Zwart', line: 'pla-basic' },
];
const RAINBOW = ['#c12e1f', '#ff6a13', '#fec600', '#00ae42', '#0086d6', '#5e43b7'];
const PASTEL = ['#e8afcf', '#a3d8e1', '#f7d959', '#c2e189', '#ae96d4', '#f99963'];
const OPTS = COLORS.map(({ value, label }) => ({ value, label }));
const lineOf = (hex: string) => COLORS.find((c) => c.value === hex)?.line;
const colorLabel = (hex: string) => COLORS.find((c) => c.value === hex)?.label.replace(' (mat)', '') ?? hex;

const WEIGHTS = [300, 400, 500, 600, 700, 800, 900].map((w) => ({ value: String(w), label: String(w) }));

const is = (key: string, ...v: string[]) => (p: Params) => v.includes(str(p, key));
const seamsOn = (p: Params) => str(p, 'seams') !== 'none';

function fontRef(p: Params): string {
  const f = p.font ? str(p, 'font') : DEFAULT_FONT;
  if (f === 'google') return fontKey('google', str(p, 'googleFont'), Number(str(p, 'googleWeight')) || 700);
  if (f === 'upload') return p.fontFile ? str(p, 'fontFile') : DEFAULT_FONT;
  return f;
}

/** Lines of the text: '|' or a newline starts a new line. */
function linesOf(p: Params): string[] {
  return String(p.text ?? '')
    .normalize('NFC')
    .split(/\||\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0);
}

// ---------------------------------------------------------------------------
// Layout

interface Glyph {
  ch: string;
  line: number;
  word: number;
  polys: Vec2[][];
  box: FieldBox;
}

/** Outline extremes per horizontal band of height `band` (index = floor(y / band) − base). */
function bandProfile(polys: Vec2[][], band: number, base: number, n: number) {
  const lo = new Float64Array(n).fill(Infinity);
  const hi = new Float64Array(n).fill(-Infinity);
  const put = (b: number, x: number) => {
    const k = b - base;
    if (k < 0 || k >= n) return;
    if (x < lo[k]) lo[k] = x;
    if (x > hi[k]) hi[k] = x;
  };
  for (const poly of polys)
    for (let i = 0; i < poly.length; i++) {
      const [ax, ay] = poly[i];
      const [bx, by] = poly[(i + 1) % poly.length];
      const b0 = Math.floor(Math.min(ay, by) / band);
      const b1 = Math.floor(Math.max(ay, by) / band);
      for (let b = b0; b <= b1; b++) {
        // the part of the edge inside this band
        const y0 = Math.max(Math.min(ay, by), b * band);
        const y1 = Math.min(Math.max(ay, by), (b + 1) * band);
        if (ay === by) {
          put(b, ax);
          put(b, bx);
          continue;
        }
        const xa = ax + ((y0 - ay) / (by - ay)) * (bx - ax);
        const xb = ax + ((y1 - ay) / (by - ay)) * (bx - ax);
        put(b, xa);
        put(b, xb);
      }
    }
  return { lo, hi };
}

/**
 * How far to move shape B (profile lo) along +x so it keeps `gap` from
 * everything placed before (profile hi): Euclidean clearance for a positive
 * gap, a horizontal overlap of −gap for a negative one. −Infinity when no band
 * is shared.
 */
function clearance(hi: Float64Array, lo: Float64Array, gap: number, band: number): number {
  let off = -Infinity;
  const n = hi.length;
  if (gap > 0) {
    const r = Math.ceil(gap / band) + 1;
    for (let a = 0; a < n; a++) {
      if (hi[a] === -Infinity) continue;
      for (let b = Math.max(0, a - r); b <= Math.min(n - 1, a + r); b++) {
        if (lo[b] === Infinity) continue;
        const dy = Math.max(0, Math.abs(a - b) - 1) * band;
        if (dy >= gap) continue;
        const need = hi[a] - lo[b] + Math.sqrt(gap * gap - dy * dy);
        if (need > off) off = need;
      }
    }
  } else
    for (let a = 0; a < n; a++) {
      if (hi[a] === -Infinity || lo[a] === Infinity) continue;
      const need = hi[a] - lo[a] + gap;
      if (need > off) off = need;
    }
  return off;
}

const shift = (polys: Vec2[][], dx: number, dy: number): Vec2[][] => polys.map((poly) => poly.map(([x, y]) => [x + dx, y + dy] as Vec2));
const swapXY = (polys: Vec2[][]): Vec2[][] => polys.map((poly) => poly.map(([x, y]) => [-y, x] as Vec2));

interface Layout {
  glyphs: Glyph[];
  missing: string[];
  notes: string[];
}

function layoutText(M: ManifoldToplevel, font: Font, lines: string[], capH: number, gap: number, wordGap: number, lineGap: number, align: string, joined: boolean): Layout {
  const size = sizeForHeight(font, capH, 'H');
  const band = Math.max(0.15, capH / 200);
  const missing = missingChars(font, lines.join(''));
  const notes: string[] = [];
  const spaceAdv = ((font.charToGlyph(' ').advanceWidth ?? font.unitsPerEm * 0.25) / font.unitsPerEm) * size;
  const lineGlyphs: Glyph[][] = [];
  let word = 0;
  lines.forEach((text, li) => {
    // every character as its own clean outline (overlapping contours resolved)
    const raw: { ch: string; polys: Vec2[][]; spaceBefore: number }[] = [];
    let spaces = 0;
    for (const ch of Array.from(text)) {
      if (/\s/.test(ch)) {
        spaces++;
        continue;
      }
      const polys = textPolygons(font, ch, size);
      if (!polys.length) continue;
      const cs = keep(new M.CrossSection(polys, 'NonZero'));
      const clean = cs.simplify(0.005).toPolygons().map((poly) => poly.map(([x, y]) => [x, y] as Vec2));
      if (!clean.length) continue;
      raw.push({ ch, polys: clean, spaceBefore: spaces });
      spaces = 0;
    }
    if (!raw.length) return;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const r of raw) {
      const b = boxOf(r.polys);
      minY = Math.min(minY, b.minY);
      maxY = Math.max(maxY, b.maxY);
    }
    const base = Math.floor(minY / band) - 2;
    const n = Math.floor(maxY / band) - base + 3;
    const hiAll = new Float64Array(n).fill(-Infinity);
    const placed: Glyph[] = [];
    let prev: FieldBox | null = null;
    let right = -Infinity;
    for (const r of raw) {
      const pr = bandProfile(r.polys, band, base, n);
      const b = boxOf(r.polys);
      if (r.spaceBefore && placed.length) word++;
      let x = 0;
      if (prev) {
        const g = r.spaceBefore ? Math.max(gap, MIN_GAP) : gap;
        let off = clearance(hiAll, pr.lo, g, band);
        if (off === -Infinity) off = right - b.minX + Math.max(g, 0);
        // never tuck a letter far under the one before it
        off = Math.max(off, prev.minX + 0.35 * (prev.maxX - prev.minX) - b.minX);
        x = off + r.spaceBefore * spaceAdv * wordGap;
      }
      const polys = shift(r.polys, x, 0);
      const box = boxOf(polys);
      for (let k = 0; k < n; k++) if (pr.hi[k] > -Infinity) hiAll[k] = Math.max(hiAll[k], pr.hi[k] + x);
      right = Math.max(right, box.maxX);
      prev = box;
      placed.push({ ch: r.ch, line: li, word, polys, box });
    }
    word++;
    lineGlyphs.push(placed);
  });
  if (!lineGlyphs.length) return { glyphs: [], missing, notes };

  // lines: horizontal alignment, then stacked with the same clearance rule (along −y)
  const widths = lineGlyphs.map((g) => {
    const b = boxOf(g.flatMap((x) => x.polys));
    return { minX: b.minX, maxX: b.maxX };
  });
  const widest = Math.max(...widths.map((w) => w.maxX - w.minX));
  const out: Glyph[] = [];
  let prevSwapped: Vec2[][] = [];
  let y = 0;
  lineGlyphs.forEach((gl, li) => {
    const w = widths[li];
    const dx = align === 'left' ? -w.minX - widest / 2 : align === 'right' ? widest / 2 - w.maxX : -(w.minX + w.maxX) / 2;
    let moved = gl.map((g) => ({ ...g, polys: shift(g.polys, dx, 0) }));
    if (li > 0) {
      // nominal baseline step, pushed further down when descenders and capitals would come too close
      y -= capH * lineGap;
      moved = moved.map((g) => ({ ...g, polys: shift(g.polys, 0, y) }));
      const cur = swapXY(moved.flatMap((g) => g.polys));
      const all = [...prevSwapped, ...cur];
      const bb = boxOf(all);
      const base = Math.floor(bb.minY / band) - 2;
      const n = Math.floor(bb.maxY / band) - base + 3;
      const need = clearance(bandProfile(prevSwapped, band, base, n).hi, bandProfile(cur, band, base, n).lo, Math.max(gap, MIN_GAP, capH * 0.08), band);
      if (need > 0) {
        y -= need;
        moved = moved.map((g) => ({ ...g, polys: shift(g.polys, 0, -need) }));
      }
    }
    for (const g of moved) g.box = boxOf(g.polys);
    prevSwapped = [...prevSwapped, ...swapXY(moved.flatMap((g) => g.polys))];
    out.push(...moved);
  });
  // centre the whole text on the origin
  const bb = boxOf(out.flatMap((g) => g.polys));
  const cx = (bb.minX + bb.maxX) / 2;
  const cy = (bb.minY + bb.maxY) / 2;
  for (const g of out) {
    g.polys = shift(g.polys, -cx, -cy);
    g.box = boxOf(g.polys);
  }
  if (joined && gap >= 0) notes.push('Bij "aan elkaar" moet de letterafstand negatief zijn (overlap), anders raken de letters elkaar niet.');
  return { glyphs: out, missing, notes };
}

// ---------------------------------------------------------------------------
// Tool

export const puffyTool: ToolDef = {
  id: 'puffy',
  name: 'Puffy namen',
  short: 'Puffy',
  icon: 'M4 18c-1.5 0-2-1-1.6-2.4L6 5.5C6.5 4 8.5 4 9 5.5l3.6 10.1c.4 1.4-.1 2.4-1.6 2.4-1 0-1.5-.6-1.8-1.4l-.4-1.1H7.2l-.4 1.1C6.5 17.4 5 18 4 18zM15 6c0-1 .8-1.8 1.8-1.8h1.5c2.6 0 4.2 1.6 4.2 3.6 0 1-.5 1.9-1.2 2.4 1.1.6 1.7 1.7 1.7 2.9 0 2.4-1.9 4.1-4.6 4.1h-1.6c-1 0-1.8-.8-1.8-1.8z',
  description: 'Je naam als opgeblazen ballonletters of met doorgestikte naden zoals een pufferjas. Vlakke achterkant, letters die elkaar nooit raken (of juist samen één stuk vormen), met een plaat of balk, magneten of een ophangoog.',
  params: [
    { type: 'group', label: 'Tekst' },
    { type: 'text', key: 'text', label: 'Tekst', default: 'Puffy', maxLength: 60, placeholder: 'bijv. je naam', help: 'Gebruik | voor een nieuwe regel, bijv. "Lieve|Noor".' },
    {
      type: 'select', key: 'font', label: 'Lettertype', default: DEFAULT_FONT,
      options: [...FONT_OPTIONS, { value: 'google', label: 'Andere Google Font (typ de naam)' }, { value: 'upload', label: 'Eigen lettertype uploaden' }],
      help: 'Dikke, ronde letters puffen het mooist (Fredoka, Bungee, Abril Fatface, Righteous).',
    },
    { type: 'text', key: 'googleFont', label: 'Naam Google Font', default: 'Baloo 2', maxLength: 60, placeholder: 'bijv. Baloo 2', help: 'Alle gratis Google Fonts (fonts.google.com). Wordt via internet geladen.', show: is('font', 'google') },
    { type: 'select', key: 'googleWeight', label: 'Dikte letter', default: '800', options: WEIGHTS, show: is('font', 'google') },
    { type: 'file', key: 'fontFile', label: 'Lettertypebestand', asset: 'font', accept: '.ttf,.otf,.woff', default: '', help: 'TTF, OTF of WOFF.', show: is('font', 'upload') },
    { type: 'number', key: 'letterH', label: 'Letterhoogte', min: 10, max: 200, step: 1, unit: 'mm', default: 45, scale: true, help: 'Hoogte van een hoofdletter.' },
    { type: 'number', key: 'spacing', label: 'Letterafstand', min: -12, max: 20, step: 0.1, unit: 'mm', default: 1.5, scale: false, help: 'Kleinste afstand tussen de letters zelf. Negatief = overlappen (alleen bij "aan elkaar").' },
    { type: 'number', key: 'wordGap', label: 'Woordafstand', min: 0, max: 3, step: 0.1, unit: '×', default: 1, scale: false, help: 'Breedte van een spatie (× de spatie van het lettertype).' },
    { type: 'number', key: 'lineGap', label: 'Regelafstand', min: 0.8, max: 2.5, step: 0.05, unit: '×', default: 1.35, scale: false, show: (p) => linesOf(p).length > 1, help: 'Afstand tussen de regels (× de letterhoogte); te dicht wordt vanzelf opgerekt.' },
    {
      type: 'select', key: 'align', label: 'Uitlijnen', default: 'center', show: (p) => linesOf(p).length > 1,
      options: [
        { value: 'center', label: 'Midden' },
        { value: 'left', label: 'Links' },
        { value: 'right', label: 'Rechts' },
      ],
    },

    { type: 'group', label: 'Puff' },
    { type: 'number', key: 'fluff', label: 'Fluffiness', min: 0, max: 100, step: 1, unit: '%', default: 70, scale: false, help: 'Laag: zacht afgerond reliëf met een vlakke bovenkant. Hoog: helemaal opgeblazen als een ballon.' },
    { type: 'number', key: 'thick', label: 'Max. dikte', min: 3, max: 40, step: 0.5, unit: 'mm', default: 14, scale: false, help: 'Brede delen puffen tot deze hoogte; smalle halen hem niet (zoals een echte ballon).' },
    { type: 'number', key: 'foot', label: 'Rechte voet', min: 0, max: 3, step: 0.1, unit: 'mm', default: 0.6, scale: false, help: 'Een recht randje onderaan: geen vlijmscherpe rand op het bed, sterkere letters.' },

    { type: 'group', label: 'Pufferjas (naden)' },
    {
      type: 'select', key: 'seams', label: 'Doorgestikte naden', default: 'none',
      options: [
        { value: 'none', label: 'Geen (ballon)' },
        { value: 'h', label: 'Horizontaal (pufferjas)' },
        { value: 'v', label: 'Verticaal' },
        { value: 'd', label: 'Schuin' },
        { value: 'ruit', label: 'Ruit (quilt)' },
      ],
    },
    { type: 'number', key: 'seamGap', label: 'Afstand tussen naden', min: 4, max: 40, step: 0.5, unit: 'mm', default: 11, scale: true, show: seamsOn },
    { type: 'number', key: 'seamDepth', label: 'Diepte naad', min: 0.5, max: 10, step: 0.1, unit: 'mm', default: 3, scale: false, show: seamsOn, help: 'De naad snijdt nooit door: hij houdt minstens 45% van de dikte.' },
    { type: 'number', key: 'seamW', label: 'Breedte naad', min: 0.6, max: 4, step: 0.1, unit: 'mm', default: 1.6, scale: false, show: seamsOn },

    { type: 'group', label: 'Letters & achterkant' },
    {
      type: 'select', key: 'join', label: 'Letters', default: 'los',
      options: [
        { value: 'los', label: 'Los (raken elkaar nooit)' },
        { value: 'samen', label: 'Aan elkaar (één ballon per woord)' },
      ],
    },
    {
      type: 'select', key: 'back', label: 'Verbinden', default: 'none',
      options: [
        { value: 'none', label: 'Niets (losse stukken)' },
        { value: 'plate', label: 'Plaat met rand (sticker)' },
        { value: 'bar', label: 'Balk achter de letters' },
      ],
    },
    { type: 'number', key: 'rim', label: 'Breedte rand', min: 1, max: 15, step: 0.5, unit: 'mm', default: 4, scale: false, show: is('back', 'plate') },
    { type: 'number', key: 'plateT', label: 'Dikte plaat/balk', min: 1, max: 6, step: 0.2, unit: 'mm', default: 2, scale: false, show: is('back', 'plate', 'bar') },
    {
      type: 'select', key: 'hang', label: 'Ophangen', default: 'none',
      options: [
        { value: 'none', label: 'Niets' },
        { value: 'magnet', label: 'Magneet in de achterkant' },
        { value: 'eye', label: 'Ophangoog (sleutelhanger)' },
      ],
    },
    { type: 'number', key: 'magD', label: 'Magneet diameter', min: 3, max: 20, step: 0.5, unit: 'mm', default: 8, scale: false, show: is('hang', 'magnet') },
    { type: 'number', key: 'magH', label: 'Magneet hoogte', min: 1, max: 5, step: 0.1, unit: 'mm', default: 2, scale: false, show: is('hang', 'magnet') },

    { type: 'group', label: 'Kleur' },
    {
      type: 'select', key: 'colors', label: 'Kleuren', default: 'one',
      options: [
        { value: 'one', label: 'Eén kleur' },
        { value: 'alt', label: 'Om en om (2 kleuren)' },
        { value: 'rainbow', label: 'Regenboog' },
        { value: 'pastel', label: 'Pastel' },
      ],
      help: 'Per letter (of per woord bij "aan elkaar"). Met een plaat: plaat en letters elk een eigen kleur via een kleurwissel.',
    },
    { type: 'select', key: 'color1', label: 'Kleur letters', default: '#e8afcf', options: OPTS, show: (p) => str(p, 'colors') === 'alt' || (str(p, 'back') === 'plate' && str(p, 'colors') === 'one') },
    { type: 'select', key: 'color2', label: 'Tweede kleur', default: '#a3d8e1', options: OPTS, show: is('colors', 'alt') },
    { type: 'select', key: 'plateColor', label: 'Kleur plaat', default: '#ffffff', options: OPTS, show: is('back', 'plate') },

    { type: 'group', label: 'Kwaliteit' },
    {
      type: 'select', key: 'quality', label: 'Kwaliteit', default: 'normal',
      options: [
        { value: 'draft', label: 'Snel (grof)' },
        { value: 'normal', label: 'Normaal' },
        { value: 'fine', label: 'Fijn (gladst, trager)' },
      ],
    },
  ],
  presets: [
    { name: 'Puffy naam', values: { text: 'Noor', font: 'bundled:fredoka', letterH: 45, fluff: 70, thick: 14, seams: 'none', join: 'los', back: 'none', colors: 'pastel' } },
    { name: 'Puffer jas', values: { text: 'Puffer', font: 'bundled:bungee', letterH: 45, fluff: 60, thick: 12, seams: 'h', seamGap: 10, seamDepth: 3, join: 'los', back: 'none', colors: 'one' } },
    { name: 'Ballonletters aan elkaar', values: { text: 'Party', font: 'bundled:fredoka', letterH: 50, spacing: -3, fluff: 90, thick: 18, seams: 'none', join: 'samen', back: 'none', colors: 'one' } },
    { name: 'Sticker met rand', values: { text: 'Lieve|Mila', font: 'bundled:fredoka', letterH: 32, fluff: 75, thick: 10, seams: 'none', join: 'los', back: 'plate', rim: 4, plateT: 2, colors: 'one', color1: '#e8afcf', plateColor: '#ffffff', hang: 'magnet', magD: 6, magH: 2 } },
    { name: 'Pufferjas sleutelhanger', values: { text: 'SAM', font: 'bundled:bungee', letterH: 30, fluff: 60, thick: 10, seams: 'h', seamGap: 7.5, seamDepth: 2.2, join: 'samen', spacing: -2.5, back: 'none', hang: 'eye', colors: 'one' } },
  ],
  assets: (p): AssetRef[] => [{ kind: 'font', key: fontRef(p) }],
  build(p, { M, printer, assets }): BuildOutput {
    const lines = linesOf(p);
    if (!lines.length) throw new UserError('Typ een naam of tekst.');
    const font = assets.font(fontRef(p));
    const capH = num(p, 'letterH');
    const joined = str(p, 'join') === 'samen';
    const back = str(p, 'back');
    const warnings: string[] = [];
    const tips: string[] = [];

    let gap = num(p, 'spacing');
    if (!joined && gap < MIN_GAP) {
      if (gap < 0) warnings.push(`Losse letters mogen elkaar niet raken: de letterafstand is ${MIN_GAP.toString().replace('.', ',')} mm in plaats van ${String(gap).replace('.', ',')} mm (kies "aan elkaar" om ze te laten overlappen).`);
      gap = MIN_GAP;
    }
    const lay = layoutText(M, font, lines, capH, gap, num(p, 'wordGap'), num(p, 'lineGap') || 1.35, str(p, 'align'), joined);
    if (lay.missing.length) warnings.push(`Het lettertype heeft geen teken voor: ${lay.missing.join(' ')}`);
    if (!lay.glyphs.length) throw new UserError('De tekst bevat geen tekens die het lettertype kent.');
    warnings.push(...lay.notes);

    // puff profile from fluffiness
    const f = Math.min(1, Math.max(0, num(p, 'fluff') / 100));
    const foot = num(p, 'foot');
    const plateT = back === 'none' ? 0 : num(p, 'plateT');
    const T = Math.max(1, num(p, 'thick') - foot);
    const profile: PuffProfile = { T, k: 0.45 + 1.15 * f, p: 2 + 2.5 * (1 - f) };
    const z0 = (back === 'plate' ? plateT : 0) + foot;

    // pieces that inflate as one: a letter, or a word when joined
    interface Piece {
      name: string;
      polys: Vec2[][];
      box: FieldBox;
      glyphs: Glyph[];
    }
    const pieces: Piece[] = [];
    if (joined) {
      const words = new Map<number, Glyph[]>();
      for (const g of lay.glyphs) words.set(g.word, [...(words.get(g.word) ?? []), g]);
      for (const gl of words.values()) {
        const cs = keep(new M.CrossSection(gl.flatMap((g) => g.polys), 'NonZero'));
        const polys = cs.toPolygons().map((poly) => poly.map(([x, y]) => [x, y] as Vec2));
        const n = cs.decompose().length;
        const name = gl.map((g) => g.ch).join('');
        if (gl.length > 1 && n >= gl.length) warnings.push(`De letters van "${name}" raken elkaar niet: maak de letterafstand negatiever.`);
        pieces.push({ name, polys, box: boxOf(polys), glyphs: gl });
      }
    } else for (const g of lay.glyphs) pieces.push({ name: g.ch, polys: g.polys, box: g.box, glyphs: [g] });

    // early footprint check (the puff never leaves the outline), before the costly inflation;
    // the exact check on the finished parts follows below
    {
      const tooBig = (name: string, w: number, d: number) => {
        if (!fitsOn(printer, [w, d, 1]))
          throw new UserError(`"${name}" is te groot voor deze printer (${Math.ceil(w)} × ${Math.ceil(d)} × ${Math.ceil(plateT + num(p, 'thick'))} mm). Maak de letters kleiner, zet de tekst op meer regels (met |) of kies losse letters.`);
      };
      const all = boxOf(pieces.flatMap((pc) => pc.polys));
      if (back === 'plate') {
        const r = 2 * num(p, 'rim');
        tooBig('Sticker', all.maxX - all.minX + r, all.maxY - all.minY + r);
      } else if (back === 'none') for (const pc of pieces) tooBig(pc.name, pc.box.maxX - pc.box.minX, pc.box.maxY - pc.box.minY);
      else {
        const lines = new Map<number, Vec2[][]>();
        for (const pc of pieces) lines.set(pc.glyphs[0].line, [...(lines.get(pc.glyphs[0].line) ?? []), ...pc.polys]);
        for (const polys of lines.values()) {
          const b = boxOf(polys);
          tooBig('Regel', b.maxX - b.minX, b.maxY - b.minY);
        }
      }
    }

    // resolution: level-set edge from the time budget, Poisson grid finer
    const q =(['draft', 'normal', 'fine'].includes(str(p, 'quality')) ? str(p, 'quality') : 'normal') as Quality;
    const seamKind = str(p, 'seams');
    const seamW = num(p, 'seamW');
    // Poisson grid: fine enough for the strokes (and the rounded seam bottoms), bounded in nodes
    let area = 0;
    for (const pc of pieces) area += (pc.box.maxX - pc.box.minX + 3) * (pc.box.maxY - pc.box.minY + 3);
    let h = Math.min(capH / 70, GRID[q]);
    if (seamKind !== 'none') h = Math.min(h, seamW * 0.18);
    // bounded node count: big letters have wide strokes and a coarse mesh anyway
    h = Math.max(h, Math.sqrt(area / 3e5));

    // seams: a channel centred on half the letter height
    let seam: SeamSpec | undefined;
    if (seamKind !== 'none') {
      const S = num(p, 'seamGap');
      const lineY = lay.glyphs[0].box; // first line's letters: centre a channel on them
      const mid = (lineY.minY + lineY.maxY) / 2;
      const c = Math.SQRT1_2;
      const fam = (nx: number, ny: number): SeamFamily => ({ nx, ny, offset: mid * ny + S / 2, spacing: S });
      const families = seamKind === 'h' ? [fam(0, 1)] : seamKind === 'v' ? [{ nx: 1, ny: 0, offset: S / 2, spacing: S }] : seamKind === 'd' ? [fam(c, c)] : [fam(c, c), fam(-c, c)];
      seam = { families, width: seamW, depth: num(p, 'seamDepth'), floor: 0.45 };
    }

    // inflate every piece: fields first, then the level-set edge from the real heights and the time budget
    const fields = pieces.map((pc) => {
      const full = solvePuff(pc.polys, pc.box, h);
      return seam ? seamedField(full, profile, seam) : full;
    });
    let V = 0;
    pieces.forEach((pc, i) => {
      V += (pc.box.maxX - pc.box.minX + 2) * (pc.box.maxY - pc.box.minY + 2) * (z0 + heightOfU(profile, fieldMax(fields[i])) + 1);
    });
    let edge = Math.max(MIN_EDGE[q], Math.cbrt((2 * V) / BUDGET[q]));
    edge = Math.min(edge, Math.max(0.25, capH / 30));
    // the rounded seam bottom needs a few samples across
    if (seam) edge = Math.min(edge, Math.max(0.3, seamW * 0.3));
    edge = Math.max(edge, Math.cbrt((2 * V) / MAX_SAMPLES));
    const solids: { piece: Piece; solid: Manifold; field: Grid2 }[] = pieces.map((pc, i) => ({
      piece: pc,
      solid: puffSolid(M, fields[i], pc.box, { profile, z0, edge }),
      field: fields[i],
    }));
    const maxPuff = Math.max(...solids.map((s) => heightOfU(profile, fieldMax(s.field))));

    // thin bits hardly puff and break easily
    const allCs = keep(new M.CrossSection(lay.glyphs.flatMap((g) => g.polys), 'NonZero'));
    if (thinArea(allCs, 1.6, 1) > 2) warnings.push('Sommige delen van de letters zijn dunner dan 1,6 mm: die puffen nauwelijks en breken makkelijk. Kies grotere letters of een dikker lettertype.');

    // colours
    const palette = (() => {
      switch (str(p, 'colors')) {
        case 'alt':
          return [str(p, 'color1'), str(p, 'color2')];
        case 'rainbow':
          return RAINBOW;
        case 'pastel':
          return PASTEL;
        default:
          return [str(p, 'color1') || COLORS[0].value];
      }
    })();

    // parts: per piece, or one per plate / per bar line
    const parts: PartOut[] = [];
    const heightAt: { solid: Manifold; at: (x: number, y: number) => number; outline: Vec2[][] }[] = [];
    if (back === 'none') {
      solids.forEach((s, i) => {
        const at = (x: number, y: number) => (s.field.sample(x, y) > 0 ? z0 + heightOfU(profile, s.field.sample(x, y)) : 0);
        heightAt.push({ solid: s.solid, at, outline: s.piece.polys });
        const color = palette[i % palette.length];
        parts.push({ name: `${i + 1}: ${s.piece.name}`, solid: s.solid, color, ...(palette.length > 1 ? { material: lineOf(color) } : {}) });
      });
    } else if (back === 'plate') {
      const rim = num(p, 'rim');
      const close = Math.max(2, capH * 0.12);
      const plateCs = grow(grow(allCs, rim + close), -close);
      const plate = plateCs.extrude(plateT);
      const platePolys = plateCs.toPolygons().map((poly) => poly.map(([x, y]) => [x, y] as Vec2));
      const solid = M.Manifold.union([plate, ...solids.map((s) => s.solid)]);
      const at = (x: number, y: number) => {
        let best = 0;
        for (const s of solids) {
          const u = s.field.sample(x, y);
          if (u > 0) best = Math.max(best, z0 + heightOfU(profile, u));
        }
        return best || (insidePolys(platePolys, x, y) ? plateT : 0);
      };
      heightAt.push({ solid, at, outline: platePolys });
      const letters = palette[0];
      parts.push({ name: 'Sticker', solid, color: letters });
    } else {
      // a flat bar per line, through the middle of the letters
      const byLine = new Map<number, typeof solids>();
      for (const s of solids) {
        const l = s.piece.glyphs[0].line;
        byLine.set(l, [...(byLine.get(l) ?? []), s]);
      }
      let li = 0;
      for (const group of byLine.values()) {
        const gl = group.flatMap((s) => s.piece.glyphs);
        const xs = gl.map((g) => (g.box.minX + g.box.maxX) / 2);
        const capBox = boxOf(gl.filter((g) => /\p{Lu}|\p{N}/u.test(g.ch)).flatMap((g) => g.polys));
        const lineBox = boxOf(gl.flatMap((g) => g.polys));
        const yb = Number.isFinite(capBox.minY) ? capBox.minY : lineBox.minY;
        const barH = Math.max(4, capH * 0.2);
        const y0 = yb + capH * 0.22;
        const x0 = Math.min(...xs);
        const x1 = Math.max(...xs);
        let solid: Manifold;
        if (x1 - x0 > 1) {
          const bar = M.CrossSection.square([x1 - x0, barH]).translate([x0, y0]);
          const rounded = grow(grow(bar, -barH * 0.45), barH * 0.45);
          solid = M.Manifold.union([rounded.extrude(plateT), ...group.map((s) => s.solid)]);
        } else solid = group.length === 1 ? group[0].solid : M.Manifold.union(group.map((s) => s.solid));
        const at = (x: number, y: number) => {
          let best = 0;
          for (const s of group) {
            const u = s.field.sample(x, y);
            if (u > 0) best = Math.max(best, z0 + heightOfU(profile, u));
          }
          return best;
        };
        heightAt.push({ solid, at, outline: group.flatMap((s) => s.piece.polys) });
        const name = group.map((s) => s.piece.name).join(joined ? ' ' : '');
        parts.push({ name: byLine.size > 1 ? `Regel ${li + 1}: ${name}` : name, solid, color: palette[0] });
        li++;
      }
      if (byLine.size > 1) tips.push('Elke regel heeft een eigen balk: plak de regels eventueel samen of kies "Plaat met rand" voor één stuk.');
      if (hasLooseBits(solids)) warnings.push('Puntjes of accenten die de balk niet raken worden losse stukjes: plak ze vast of kies "Plaat met rand".');
    }

    // magnets or a hanging eye
    const hang = str(p, 'hang');
    if (hang === 'magnet') {
      const r = num(p, 'magD') / 2 + 0.1;
      const depth = num(p, 'magH') + 0.2;
      let missed = 0;
      parts.forEach((part, i) => {
        const ha = heightAt[i];
        const b = boxOf(ha.outline);
        const count = Math.max(1, Math.min(6, Math.round((b.maxX - b.minX) / 80)));
        const spots = magnetSpots(ha.at, b, r, depth, count, h);
        if (!spots.length) {
          missed++;
          return;
        }
        const cuts = spots.map(([x, y, room]) => {
          const cone = Math.max(0, Math.min(r - 0.3, room - depth - 0.8));
          const body = M.Manifold.cylinder(depth + 0.01, r, r, 48).translate([x, y, -0.01]);
          const roof = cone > 0.05 ? M.Manifold.cylinder(cone, r, r - cone, 48).translate([x, y, depth]) : null;
          return roof ? body.add(roof) : body;
        });
        part.solid = part.solid.subtract(M.Manifold.union(cuts));
      });
      if (missed) warnings.push(`${missed === parts.length ? 'Geen enkel stuk' : `${missed} stuk(ken)`} is dik genoeg voor een magneet van ${num(p, 'magH').toString().replace('.', ',')} mm: kies een dunnere magneet of een grotere dikte.`);
      tips.push(`Magneten: Ø${num(p, 'magD').toString().replace('.', ',')} × ${num(p, 'magH').toString().replace('.', ',')} mm (neodymium), met een druppel secondelijm in de achterkant. Let op de polen als ze tegen elkaar moeten houden.`);
    } else if (hang === 'eye') {
      parts.forEach((part, i) => {
        const ha = heightAt[i];
        part.solid = addEye(M, part.solid, ha.outline, capH);
      });
      tips.push('Ophangoog: rijg er een sleutelring (Ø 3–4 mm draad) of een lintje door.');
    }

    // fit on the printer
    for (const part of parts) {
      const bb = part.solid.boundingBox();
      const size: [number, number, number] = [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]];
      if (!fitsOn(printer, size))
        throw new UserError(`"${part.name}" is te groot voor deze printer (${size.map((v) => Math.ceil(v)).join(' × ')} mm). Maak de letters kleiner, zet de tekst op meer regels (met |) of kies losse letters.`);
    }

    // assembled view: everything where it was laid out
    const scene: SceneItem[] | undefined = parts.length > 1 ? parts.map((_, i) => ({ kind: 'part', part: i, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] })) : undefined;

    const all = M.Manifold.union(parts.map((x) => x.solid)).boundingBox();
    const info: InfoBlock[] = [
      {
        kind: 'kv',
        title: 'Puffy',
        rows: [
          ['Totale maat', `${Math.round(all.max[0] - all.min[0])} × ${Math.round(all.max[1] - all.min[1])} × ${(all.max[2] - all.min[2]).toFixed(1).replace('.', ',')} mm`],
          ['Onderdelen', String(parts.length)],
          ['Hoogste puff', `${(z0 + maxPuff).toFixed(1).replace('.', ',')} mm`],
        ],
      },
    ];
    if (back === 'plate') {
      info.push({
        kind: 'kv',
        title: 'Kleurwissel (optioneel)',
        rows: [
          ['Begin', `plaat – ${colorLabel(str(p, 'plateColor'))}`],
          [`vanaf ${plateT.toFixed(1).replace('.', ',')} mm`, `letters – ${colorLabel(palette[0])}`],
        ],
      });
      tips.push('Twee kleuren in één print: schuif in Bambu Studio de laagschuif naar de hoogte uit "Kleurwissel", klik op "+" en kies het filament van de letters.');
    }
    if (back === 'none' && parts.length > 1)
      tips.push(
        palette.length > 1
          ? `Elk${joined ? ' woord' : 'e letter'} is een eigen stuk in een eigen kleur: zo print je de naam in alle kleuren zonder wissels per laag.`
          : `Elk${joined ? ' woord' : 'e letter'} is een eigen stuk; leg ze samen op de printplaat of verdeel ze over meer platen.`,
      );
    tips.push('Print met 0,12–0,16 mm lagen (of variabele laaghoogte) voor een gladde puff; 2–3 wanden en 10–15% vulling is genoeg.');
    if (q === 'draft') tips.push('Kwaliteit staat op snel: kies "Normaal" of "Fijn" voor een gladder resultaat voordat je exporteert.');

    return { parts, scene, info, tips, warnings, defaultView: parts.length > 1 ? 'assembly' : 'plate' };
  },
};

/** Letters made of more than one body (i-dots, accents): those bits do not reach a bar. */
function hasLooseBits(solids: { solid: Manifold }[]) {
  return solids.some((s) => s.solid.decompose().length > 1);
}

function insidePolys(polys: Vec2[][], x: number, y: number) {
  let c = false;
  for (const poly of polys)
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i];
      const [xj, yj] = poly[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
  return c;
}

/**
 * Up to `count` places for a magnet pocket where the part is thickest: at
 * least 0.8 mm of material over the whole pocket and a wall of 0.8 mm around
 * it. Returns [x, y, room] with room = the lowest top over the pocket.
 */
function magnetSpots(at: (x: number, y: number) => number, b: FieldBox, r: number, depth: number, count: number, h: number): [number, number, number][] {
  const step = Math.max(h * 2, r / 4);
  const cand: [number, number, number][] = [];
  for (let y = b.minY + r; y <= b.maxY - r; y += step)
    for (let x = b.minX + r; x <= b.maxX - r; x += step) {
      const z = at(x, y);
      if (z > depth + 0.8) cand.push([x, y, z]);
    }
  cand.sort((a, c) => c[2] - a[2]);
  const out: [number, number, number][] = [];
  const sep = Math.max(4 * r, (b.maxX - b.minX) / (count + 1));
  for (const [x, y] of cand.slice(0, 3000)) {
    if (out.length >= count) break;
    if (out.some(([ox, oy]) => Math.hypot(x - ox, y - oy) < sep)) continue;
    let room = at(x, y);
    let wall = Infinity;
    for (let k = 0; k < 24 && room >= depth + 0.8; k++) {
      const a = (k / 24) * Math.PI * 2;
      const c = Math.cos(a);
      const sn = Math.sin(a);
      room = Math.min(room, at(x + r * c, y + r * sn), at(x + r * 0.55 * c, y + r * 0.55 * sn));
      wall = Math.min(wall, at(x + (r + 0.8) * c, y + (r + 0.8) * sn));
    }
    if (room >= depth + 0.8 && wall > 0.3) out.push([x, y, room]);
  }
  return out;
}

/**
 * A flat tab with a hole above the top edge of the outline: tried along the
 * top, the place where the tab overlaps the letters most (near the middle)
 * while the hole stays clear of them.
 */
function addEye(M: ManifoldToplevel, solid: Manifold, outline: Vec2[][], capH: number): Manifold {
  const cs = keep(new M.CrossSection(outline, 'NonZero'));
  const b = boxOf(outline);
  const R = Math.max(4, Math.min(7, capH * 0.12));
  const hole = Math.max(1.75, R * 0.4);
  const t = 3;
  const mid = (b.minX + b.maxX) / 2;
  let best: { x: number; y: number; score: number } | null = null;
  const steps = Math.max(8, Math.min(60, Math.round((b.maxX - b.minX) / (R / 2))));
  for (let k = 0; k <= steps; k++) {
    const x = b.minX + ((b.maxX - b.minX) * k) / steps;
    // top of the outline on this vertical line
    let top = -Infinity;
    for (const poly of outline)
      for (let i = 0; i < poly.length; i++) {
        const [ax, ay] = poly[i];
        const [bx, by] = poly[(i + 1) % poly.length];
        if ((ax <= x) === (bx <= x)) continue;
        top = Math.max(top, ay + ((x - ax) / (bx - ax)) * (by - ay));
      }
    if (top === -Infinity) continue;
    const y = top + hole + 1;
    if (!cs.intersect(M.CrossSection.circle(hole + 0.8, 24).translate([x, y])).isEmpty()) continue;
    const tab = M.CrossSection.hull([M.CrossSection.circle(R, 32).translate([x, y]), M.CrossSection.circle(R, 32).translate([x, y - R])]);
    const score = cs.intersect(tab).area() * (1 - (0.5 * Math.abs(x - mid)) / Math.max(1, b.maxX - b.minX));
    if (!best || score > best.score) best = { x, y, score };
  }
  if (!best) return solid;
  const shape = M.CrossSection.hull([M.CrossSection.circle(R, 64).translate([best.x, best.y]), M.CrossSection.circle(R, 64).translate([best.x, best.y - R])]);
  // convex, so the hull of the plate and its inset top gives a 45° chamfer all round
  const tab = M.Manifold.hull([shape.extrude(t - 0.6), shape.offset(-0.6, 'Round', 2, 16).extrude(0.6).translate([0, 0, t - 0.6])]);
  const cut = M.Manifold.cylinder(t * 4, hole, hole, 32).translate([best.x, best.y, -t]);
  return solid.add(tab).subtract(cut);
}

