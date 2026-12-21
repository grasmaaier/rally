import type { Manifold, ManifoldToplevel } from 'manifold-3d';
import type { BuildOutput, Estimate, InfoBlock, ParamDef, Params, PartOut, Preset, SceneItem, SlicerHints, ToolDef } from '../core/types';
import { UserError, bool, num, str } from '../core/types';
import { fitsOn, usable } from '../core/printer';
import { TAU, clamp, lerp, mul, rotX, rotZ, smoothstep, translation, type M4 } from '../geom/helpers';
import { ROUND, latheInnerSegs, latheSolid, latheVolume, mirrorSamples, printable, printableSplit, slopeOf, sampleAt, sampleRange, simplifySamples, type LathePattern, type LatheSample } from '../geom/lathe';
import {
  BORE_R, BULBS, COLOR_OPTIONS, CORE_R, COUNTED, KAP_OPTIONS, MAT_OPTIONS, POST_HOLE, RECESS, RECESS_HUB, SHAPE_OPTIONS, SOCKETS, SPACERS, SPIGOT, SPLIT_OPTIONS, TEXTURE_OPTIONS,
  bulbGlass, bulbOptions, closingKap, isFluted, kapRadius, usesProfile, patternFor, ringFactor, shapeRadius, type Bulb, type SegSpec, type Socket,
} from './lampParts';
import { fluteDepthFrac, fluteOf, flutedShellFits, flutedShellSolid, sleeveInnerMin, sleeveSolid, type Flute, type SleeveSpec } from './lampFlute';
import { HOLEABLE, LAYER_CEIL, LAYER_PATTERNS, RELIEF as RELIEF_PATS, THICK as THICK_PATS, isShaded, layerBudget, layerField, layerHoles, layerParams, layersOf, patternLabel, type Hole as LayerHole, type LayerSetup, type LayerSpec } from './lampLayers';
import { gridEnvelope, gridSolid, shadeGrid, type ShadeGrid } from '../geom/shade';
import { ringsOf, wallSolid, type Ring } from '../geom/thread';
import {
  DISC, clickOf, discSolid, discThickness, fingerNote, fitDims, fitParams, grooveHW, hubSolid, isPrinted, jointTurn, meshTurn, pieceHeight, shellParams, splitTube,
  threadInfo, topCapLayout, topCapSolid, tubeParams, tubePieceSolid, tubeSys, validLen, type Click, type Groove, type TubePiece, type TubeSys,
} from './lampTube';
import { SHELL_SHAPES, shellGrid, shellProfile, shellSamples as shellEnvelope, solidVolume, type ShellHub, type ShellProfile } from './lampShell';
import {
  HIDDEN, SEAM_THREAD, bandRings, ceilingVentArea, ceilingVentCutters, closedOf, closedParams, floorVents, inwardSamples, neckSolid, partnerRadius, partnerSamples, seamOf, seamVentArea,
  seamVentCutters, ventCutters, type CeilingVents, type ClosedSetup, type Inward, type Seam,
} from './lampClosed';
import { JOINT, closingOf, jointSolids, splitSolid, type ClosingMode } from './lampSplit';
import { ProfileError, decodeProfile, profileProblem } from '../geom/profile';

export const MAX_SEGMENTS = 8;
/** Smallest wall around the bore of a solid segment (keeps the recess cone intact). */
const SOLID_WALL = 1.2;
const SPIGOT_WALL = 0.5;
const COVER = { wall: 2, floor: 3, gap: 1, open: 6 };
const BASE = { top: 8, rimH: 12, rimW: 7, wall: 3, lidT: 3, slotW: 8, slotH: 9 };
const CAP = { r: 17, h: 34, cavityR: 13, holeR: 4, top: 3 };
const CANOPY = { floor: 3, wall: 2.4, boss: 5, screw: 4.5, cable: 3.5, knot: 9, knotH: 7 };
const DZ = 0.25;
/**
 * Shades for spiral vase mode: one wall line of at most `line` mm (0.4 nozzle),
 * 0.2 mm layers, a flat ceiling of `ceil` mm that prints as the solid bottom
 * layers (the slicer keeps holes there; above them it prints only the
 * largest outer contour as one spiralling line).
 */
export const VASE = { line: 1, layer: 0.2, ceil: 2 };
export type KapMode = 'spiraal' | 'eenwand' | 'gewoon';
export const KAP_PRINT: { value: KapMode; label: string }[] = [
  { value: 'spiraal', label: 'Echte vase mode (spiraal, snelst)' },
  { value: 'eenwand', label: 'Eén print: plafond normaal, kap als één wand' },
  { value: 'gewoon', label: 'Gewone wand' },
];
/** Steel M10x1 lamp tube: grams per mm. */
const TUBE_G_PER_MM = 0.22;

type Role = 'seg' | 'kap' | 'laag' | 'lamel' | 'posts' | 'base' | 'cover' | 'cap' | 'canopy' | 'shell' | 'disc' | 'kap2' | 'topcap';
type FaceKind = 'flat' | 'spigot' | 'recess' | 'posts';

interface Hole {
  /** Stack-local face (0 = bottom, 1 = top). */
  face: 0 | 1;
  x: number;
  y: number;
  r: number;
}

interface Piece {
  role: Role;
  name: string;
  color: string;
  spec?: SegSpec;
  h: number;
  /** World z of the body bottom. */
  z0: number;
  flipped: boolean;
  pattern: LathePattern;
  minInner: number;
  faces: [FaceKind, FaceKind];
  /** Solid material around the tube from each face (for recesses and post holes). */
  hub: [number, number];
  /** Kap: thickness of the ceiling around the tube. */
  ceil: number;
  /** Kap rim / lamel: smallest inner radius where posts are anchored. */
  anchorR: number;
  holes: Hole[];
  /** Stack-local range of the samples (spigots stick out of [0, h]). */
  zmin: number;
  zmax: number;
  final: LatheSample[];
  partIndex: number;
  // posts spacer
  postR?: number;
  postCircle?: number;
  postCount?: number;
  postPhase?: number;
  chain?: boolean;
  /** Largest radius after making it printable / as designed. */
  shrunk?: number;
  // layered shades (the kap = layer 1, nested 'laag' pieces inside)
  layer?: LayerSpec;
  /** Patterned shade mesh (instead of the plain lathe). */
  grid?: ShadeGrid;
  openings?: LayerHole[];
  /** Inner layer: outer radius at a stack height (canonical, rim at z = 0). */
  profile?: (z: number) => number;
  /** Centring cone on the cavity side of the ceiling (for the next layer). */
  spigotIn?: boolean;
  /** Centring recess in the top face of the ceiling (inner layers). */
  recessTop?: boolean;
  // printed screw tube
  /** Hollow segment: profile (stack coordinates). */
  shell?: ShellProfile;
  /** Disc hubs reaching into this shell. */
  hubs?: ShellHub[];
  /** Disc: radius, hub direction in the world (+1 up) and length. */
  discR?: number;
  hubDir?: 1 | -1;
  hubLen?: number;
  /** V-grooves that centre the rims of neighbouring shells (stack faces). */
  grooves?: Groove[];
  /** Turn about the axis in the world (threads must mesh). */
  rot?: number;
  /** Closed lamp: seam thread on the rim of the kap (neck) or of the second shade (band). */
  seam?: Seam;
  /** Second shade that curves inward to an opening. */
  inward?: Inward;
  /** Fluted kap (ribbed glass sleeve): flutes and the solid to build. */
  flute?: Flute;
  sleeve?: SleeveSpec;
  /** Disc: filament of the neighbour whose colour it takes. */
  material?: string;
  /** Kap that closes in again steeper than 45° (see lampSplit.ts). */
  closing?: Closing;
}

interface Closing {
  mode: ClosingMode;
  /** Widest point, from the rim (canonical mm). */
  zw: number;
  /** 'delen': the cut in print coordinates (ceiling on the bed). */
  zs?: number;
  /** 'delen': even the halves would be filled in somewhere (an S-shaped profile). */
  residual?: boolean;
  /** 'support': print heights that hang over. */
  zones?: [number, number][];
  /** 'druppel' / 'delen': how much narrower the widest point became (0–1). */
  trimmed?: number;
}

/** Blend width (mm) of the cut-back cones of a turned part (C1 teardrop): only on the decorative shapes. */
const blendOf = (pc: Piece) => (pc.role === 'seg' || pc.role === 'kap' || pc.role === 'lamel' ? clamp(0.03 * pc.h, 1.5, 5) : 0);

// ---------------------------------------------------------------------------
// Parameters

const DEFAULT_SLOTS: Partial<SegSpec>[] = [
  { shape: 'bloem', D: 130, H: 16, n: 8, v: 0.5, color: '#e7a3b0' },
  { shape: 'bol', D: 74, H: 62, color: '#e8b931' },
  { shape: 'kussen', D: 112, H: 28, color: '#8fae8b' },
  { shape: 'bloem', D: 150, H: 16, n: 6, v: 0.6, color: '#c8693f' },
  { shape: 'cilinder', D: 90, H: 40, color: '#d8c3a0' },
  { shape: 'tol', D: 110, H: 60, color: '#2f7f7a' },
  { shape: 'schijf', D: 160, H: 6, color: '#c8352e' },
  { shape: 'kegel', D: 120, H: 60, color: '#2f5aa8' },
];

const isOn = (p: Params, i: number) => Math.round(num(p, 'count')) >= i;
const shapeOf = (p: Params, i: number) => str(p, `s${i}Shape`);
const pendant = (p: Params) => str(p, 'lampType') === 'pendant';
const anyKap = (p: Params) => Array.from({ length: MAX_SEGMENTS }, (_, i) => i + 1).some((i) => isOn(p, i) && shapeOf(p, i) === 'kap');

function slotParams(i: number): ParamDef[] {
  const k = (x: string) => `s${i}${x}`;
  const d = DEFAULT_SLOTS[i - 1];
  const on = (p: Params) => isOn(p, i);
  const sh = (p: Params) => shapeOf(p, i);
  const fluted = (p: Params) => on(p) && isFluted({ shape: sh(p), kap: str(p, k('Kap')) });
  return [
    { type: 'group', label: `Segment ${i}${i === 1 ? ' (bovenste)' : ''}`, show: on },
    { type: 'select', key: k('Shape'), label: 'Vorm', options: SHAPE_OPTIONS, default: d.shape ?? 'cilinder', show: on },
    { type: 'select', key: k('Kap'), label: 'Kapvorm', options: KAP_OPTIONS, default: 'koepel', show: (p) => on(p) && sh(p) === 'kap' },
    {
      type: 'number', key: k('D'), label: 'Diameter', min: 20, max: 310, step: 1, unit: 'mm', default: d.D ?? 100, show: on,
      help: 'Grootste diameter. Bij stijlen: de cirkel waarop de stijlen staan.',
    },
    {
      type: 'number', key: k('H'), label: 'Hoogte', min: 4, max: 300, step: 1, unit: 'mm', default: d.H ?? 40, show: on,
      help: 'Bij een afstandshouder: de tussenruimte tussen de segmenten.',
    },
    {
      type: 'number', key: k('Var'), label: 'Vormvariant', min: 0, max: 100, step: 1, unit: '%', default: Math.round((d.v ?? 0.3) * 100),
      show: (p) => on(p) && sh(p) !== 'hals' && !usesProfile({ shape: sh(p), kap: str(p, k('Kap')) }),
      help: 'Bol: grootte van de platte kanten · kussen: hoe bol de rand is · cilinder/schijf: afronding · tol/diabolo: diameter van punten/taille · kegel/trap/kap: diameter boven · bolle kap: diameter van de opening · koepel: platte top · boog: hoogte van de boog · bloem/tandwiel: diepte van blaadjes/tanden · ribbelring/geribbelde koker: diepte van de groeven (tot 20% van de straal) · stijlen: dikte · lamel: breedte van de ring.',
    },
    {
      type: 'number', key: k('N'), label: 'Aantal', min: 1, max: 48, step: 1, default: d.n ?? 3,
      show: (p) => on(p) && (COUNTED.has(sh(p)) || (sh(p) === 'kap' && (str(p, k('Kap')) === 'trap' || str(p, k('Kap')) === 'geribbeld'))),
      help: 'Pieken (tol), taillies (diabolo), treden (trap), blaadjes (bloem), tanden (tandwiel), ribben (geribbeld) of stijlen.',
    },
    {
      type: 'text', key: k('Prof'), label: 'Eigen profiel', default: '', maxLength: 1500, show: () => false,
      help: 'Getekend met "Teken profiel" in de lampontwerper: punten (straal-hoogte in duizendsten), hoeken en gladheid.',
    },
    {
      type: 'select', key: k('Split'), label: 'Kap die weer dichtloopt', options: SPLIT_OPTIONS, default: 'druppel',
      show: (p) => on(p) && sh(p) === 'kap' && closingKap(str(p, k('Kap'))),
      help: 'Hangt de kap ergens steiler over dan Max. overhang (standaard 45°)? Druppelvorm: één stuk zonder support, waar het te steil is loopt hij als rechte kegel die vloeiend in de vorm overgaat (ook voor vase mode). In 2 delen: gedeeld op de breedste plek, de delen klikken in elkaar (meer van de bol blijft over). Met support: één stuk in de precieze vorm; Bambu Studio zet er support onder.',
    },
    { type: 'bool', key: k('Flip'), label: 'Ondersteboven', default: false, show: (p) => on(p) && !SPACERS.has(sh(p)) && sh(p) !== 'kap' && sh(p) !== 'lamel' && sh(p) !== 'ribring' },
    { type: 'select', key: k('Tex'), label: 'Textuur', options: TEXTURE_OPTIONS, default: 'glad', show: (p) => on(p) && sh(p) !== 'stijlen' && !fluted(p) },
    {
      type: 'number', key: k('TexN'), label: 'Aantal vouwen / ringen', min: 2, max: 180, step: 1, default: 96,
      show: (p) => on(p) && sh(p) !== 'stijlen' && !fluted(p) && str(p, k('Tex')) !== 'glad',
      help: 'Plissé en ribbels: 8–180 rondom. Ringen: aantal over de hoogte.',
    },
    {
      type: 'number', key: k('Groove'), label: 'Groefbreedte', min: 20, max: 80, step: 1, unit: '%', default: 45, show: fluted,
      help: 'Breedte van een groef t.o.v. één rib plus groef. Smal: brede glazen staven met smalle groeven.',
    },
    {
      type: 'number', key: k('Round'), label: 'Afronding ribben', min: 0, max: 100, step: 1, unit: '%', default: 80, show: fluted,
      help: '0%: scherpe randen · 100%: ronde ribben zoals glazen staafjes. De groeven zijn altijd U-vormig.',
    },
    {
      type: 'number', key: k('Scallop'), label: 'Gekartelde rand', min: 0, max: 80, step: 1, unit: 'mm', default: 0,
      show: (p) => on(p) && sh(p) === 'kap' && str(p, k('Kap')) === 'geribbeld',
      help: 'Elke tweede rib loopt zoveel verder door, met een rond eind (0 = rechte rand). Bij het printen ligt de rand boven: geen support nodig.',
    },
    { type: 'select', key: k('Color'), label: 'Kleur', options: COLOR_OPTIONS, default: d.color ?? '#f2efe8', show: on },
    {
      type: 'select', key: k('Mat'), label: 'Materiaal', options: MAT_OPTIONS, default: 'auto', show: on,
      help: 'Automatisch: kappen, lamellen en ribbelringen doorschijnend (PETG translucent), de rest in het filament dat je kiest. Doorschijnend: gloeit mee. Dekkend: mat gekleurd (PLA Matte; bij de lamp PETG).',
    },
  ];
}

const BASE_SHAPES = [
  { value: 'schijf', label: 'Schijf (afgeronde rand)' },
  { value: 'kegel', label: 'Kegel' },
  { value: 'koepel', label: 'Koepel' },
  { value: 'trap', label: 'Getrapt' },
];

const params: ParamDef[] = [
  { type: 'group', label: 'Lamp' },
  {
    type: 'select', key: 'lampType', label: 'Soort lamp', default: 'table',
    options: [
      { value: 'table', label: 'Tafellamp (lamp boven, verzwaarde voet)' },
      { value: 'pendant', label: 'Hanglamp (lamp onder, aan het snoer)' },
    ],
  },
  {
    type: 'number', key: 'count', label: 'Aantal segmenten', min: 1, max: MAX_SEGMENTS, step: 1, default: 4,
    help: 'Segment 1 is het bovenste. Alle segmenten schuiven over één holle schroefbuis (of een gekochte draadbuis M10x1).',
  },
  ...tubeParams,
  ...Array.from({ length: MAX_SEGMENTS }, (_, i) => slotParams(i + 1)).flat(),
  ...layerParams(anyKap),
  ...closedParams(anyKap),
  { type: 'group', label: 'Fitting & lamp' },
  {
    type: 'select', key: 'socket', label: 'Fitting', default: 'e27',
    options: [
      { value: 'e27', label: 'E27 (Ø40 × 58 mm, M10-nippel)' },
      { value: 'e14', label: 'E14 (Ø29 × 45 mm, M10-nippel)' },
      { value: 'g9', label: 'G9 (Ø22 × 26 mm, M10-nippel)' },
    ],
  },
  { type: 'select', key: 'bulb27', label: 'Lamp', options: bulbOptions('e27'), default: 'g95', show: (p) => str(p, 'socket') === 'e27' },
  { type: 'select', key: 'bulb14', label: 'Lamp', options: bulbOptions('e14'), default: 'g45', show: (p) => str(p, 'socket') === 'e14' },
  {
    type: 'number', key: 'clearance', label: 'Afstand lamp – kap', min: 5, max: 50, step: 1, unit: 'mm', default: 15,
    help: 'Minimale ruimte tussen het glas en geprinte delen. Alleen LED-lampen gebruiken.',
  },
  { type: 'bool', key: 'cover', label: 'Fittingkraag', default: true, show: (p) => !isPrinted(p), help: 'Een geprint kokertje rond de fitting (niet nodig in een kap).' },
  ...fitParams,
  {
    type: 'select', key: 'cupColor', label: 'Kleur dop (fitting)', options: [{ value: 'auto', label: 'Automatisch' }, ...COLOR_OPTIONS], default: 'auto', show: isPrinted,
    help: 'De dop met de klik aan het eind van de buis. Automatisch: zonder kap (blote lamp) de kleur van het deel erboven, anders die van de buis. Een eigen kleur print je in PETG.',
  },
  { type: 'group', label: 'Afwerking' },
  { type: 'number', key: 'texDepth', label: 'Diepte textuur', min: 0.4, max: 4, step: 0.1, unit: 'mm', default: 1.4 },
  {
    type: 'select', key: 'kapPrint', label: 'Kap printen', options: KAP_PRINT, default: 'spiraal', show: anyKap,
    help: 'Echte vase mode: de kap krijgt een eigen printplaat voor spiraalvaas (snelst, geen naad); het vlakke plafond met het gat voor de buis zijn de bodemlagen, de fitting zit in de dop van de buis. Eén print: plafond met gewone instellingen, daarboven één wand via een hoogtebereik in de 3MF (één naad). Gewone wand: 1–2 wandlussen zoals je zelf instelt.',
  },
  { type: 'number', key: 'shadeWall', label: 'Wand van kappen', min: 0.8, max: 3, step: 0.1, unit: 'mm', default: 1.2, help: '1–2 wandlussen wit PETG/PLA laten het licht mooi door. In vase mode of als één wand hoogstens 1 mm (één lijn van een 0,4-nozzle).' },
  {
    type: 'number', key: 'maxOverhang', label: 'Max. overhang', min: 45, max: 60, step: 1, unit: '°', default: 45,
    help: 'Hoe schuin een wand zonder support mag hangen (vanaf verticaal). Bollere vormen krijgen daaronder een rechte kegel die er vloeiend in overloopt (druppelvorm). 45° lukt altijd; in vase mode met dunne lagen (0,12–0,16 mm) lukt meestal 50–60°.',
  },
  ...shellParams,
  { type: 'group', label: 'Hanglamp', show: pendant },
  { type: 'bool', key: 'cableCap', label: 'Kapje over moer en trekontlasting', default: true, show: (p) => pendant(p) && !isPrinted(p) },
  {
    type: 'select', key: 'capColor', label: 'Kleur topkapje', options: [{ value: 'auto', label: 'Automatisch' }, ...COLOR_OPTIONS], default: 'auto',
    show: (p) => pendant(p) && (isPrinted(p) || bool(p, 'cableCap')),
    help: 'Het kapje boven op de lamp (trekontlasting van het snoer). Automatisch: de kleur van het bovenste deel. Een eigen kleur wordt mat, zoals een gekleurd cilindertje aan het snoer.',
  },
  { type: 'bool', key: 'canopy', label: 'Plafondkap', default: true, show: pendant },
  { type: 'number', key: 'canopyD', label: 'Diameter plafondkap', min: 80, max: 160, step: 1, unit: 'mm', default: 110, show: (p) => pendant(p) && bool(p, 'canopy') },
  { type: 'number', key: 'canopyH', label: 'Hoogte plafondkap', min: 20, max: 50, step: 1, unit: 'mm', default: 28, show: (p) => pendant(p) && bool(p, 'canopy') },
  {
    type: 'number', key: 'canopyScrews', label: 'Schroefafstand', min: 40, max: 130, step: 1, unit: 'mm', default: 70, show: (p) => pendant(p) && bool(p, 'canopy'),
    help: 'Twee schroeven 4 mm door de kap in pluggen naast de plafonddoos (of in de schroefogen van de doos).',
  },
  { type: 'select', key: 'canopyColor', label: 'Kleur plafondkap', options: COLOR_OPTIONS, default: '#f2efe8', show: (p) => pendant(p) && bool(p, 'canopy') },
  { type: 'group', label: 'Voet (tafellamp)', show: (p) => !pendant(p) },
  { type: 'select', key: 'baseShape', label: 'Vorm voet', options: BASE_SHAPES, default: 'schijf', show: (p) => !pendant(p) },
  { type: 'number', key: 'baseD', label: 'Diameter voet', min: 80, max: 310, step: 1, unit: 'mm', default: 150, show: (p) => !pendant(p) },
  { type: 'number', key: 'baseH', label: 'Hoogte voet', min: 30, max: 120, step: 1, unit: 'mm', default: 40, show: (p) => !pendant(p) },
  { type: 'select', key: 'baseColor', label: 'Kleur voet', options: COLOR_OPTIONS, default: '#c8693f', show: (p) => !pendant(p) },
  {
    type: 'select', key: 'ballast', label: 'Verzwaring', default: 'staal', show: (p) => !pendant(p),
    options: [
      { value: 'staal', label: 'Stalen ringen / kogels (~4,5 g/cm³)' },
      { value: 'zand', label: 'Zand in een zakje (~1,5 g/cm³)' },
      { value: 'geen', label: 'Geen' },
    ],
  },
  { type: 'bool', key: 'felt', label: 'Uitsparingen voor viltjes', default: true, show: (p) => !pendant(p) },
];

// ---------------------------------------------------------------------------
// Specs

function specOf(p: Params, i: number): SegSpec {
  const k = (x: string) => `s${i}${x}`;
  return {
    slot: i,
    shape: str(p, k('Shape')),
    kap: str(p, k('Kap')),
    D: clamp(num(p, k('D')), 20, 400),
    H: clamp(num(p, k('H')), 2, 400),
    v: clamp(num(p, k('Var')) / 100, 0, 1),
    n: clamp(Math.round(num(p, k('N'))), 1, 48),
    flip: bool(p, k('Flip')),
    tex: isFluted({ shape: str(p, k('Shape')), kap: str(p, k('Kap')) }) ? 'glad' : str(p, k('Tex')),
    texN: clamp(Math.round(num(p, k('TexN'))), 2, 180),
    color: str(p, k('Color')),
    mat: MAT_OPTIONS.some((o) => o.value === p[k('Mat')]) ? str(p, k('Mat')) : 'auto',
    groove: clamp(Number.isFinite(num(p, k('Groove'))) ? num(p, k('Groove')) / 100 : 0.45, 0, 1),
    round: clamp(Number.isFinite(num(p, k('Round'))) ? num(p, k('Round')) / 100 : 0.8, 0, 1),
    scallop: clamp(Number.isFinite(num(p, k('Scallop'))) ? num(p, k('Scallop')) : 0, 0, 200),
    prof: usesProfile({ shape: str(p, k('Shape')), kap: str(p, k('Kap')) }) ? checkedProfile(String(p[k('Prof')] ?? ''), i) : '',
    split: (['druppel', 'delen', 'support'] as const).find((m) => m === str(p, k('Split'))) ?? 'druppel',
  };
}

/** A drawn profile from the parameters, checked (a broken or hand-edited one gives a clear message). */
function checkedProfile(text: string, slot: number): string {
  try {
    const prof = decodeProfile(text);
    const bad = prof && profileProblem(prof.pts);
    if (bad) throw new ProfileError(bad);
  } catch (err) {
    if (err instanceof ProfileError) throw new UserError(`Segment ${slot}: ${err.message}`);
    throw err;
  }
  return text;
}

const shapeLabel = (s: SegSpec) =>
  s.shape === 'kap' ? `Kap ${KAP_OPTIONS.find((o) => o.value === s.kap)?.label.toLowerCase() ?? ''}` : (SHAPE_OPTIONS.find((o) => o.value === s.shape)?.label ?? s.shape);

const SHORT: Record<string, string> = {
  bol: 'Bol', kussen: 'Kussen', cilinder: 'Cilinder', tol: 'Tol', diabolo: 'Diabolo', kegel: 'Kegel', koepel: 'Koepel', boog: 'Boog', trap: 'Ziggurat',
  bloem: 'Bloemschijf', tandwiel: 'Tandwiel', schijf: 'Schijf', hals: 'Hals', stijlen: 'Stijlen', kap: 'Kap', lamel: 'Lamel', ribring: 'Ribbelring', eigen: 'Eigen profiel',
};
const shortName = (s: SegSpec) => SHORT[s.shape] ?? s.shape;

export function bulbOf(p: Params): { socket: Socket; bulb: Bulb; key: string } {
  const sk = SOCKETS[str(p, 'socket')] ? str(p, 'socket') : 'e27';
  const key = sk === 'e27' ? str(p, 'bulb27') : sk === 'e14' ? str(p, 'bulb14') : 'g9';
  const bulb = BULBS[key] && BULBS[key].socket === sk ? BULBS[key] : BULBS[sk === 'e27' ? 'a60' : sk === 'e14' ? 'p45' : 'g9'];
  return { socket: SOCKETS[sk], bulb, key };
}

function newPiece(role: Role, name: string, color: string, h: number, spec?: SegSpec): Piece {
  return {
    role, name, color, spec, h, z0: 0, flipped: false, pattern: ROUND, minInner: BORE_R,
    faces: ['flat', 'flat'], hub: [h, h], ceil: 3, anchorR: Infinity, holes: [], zmin: 0, zmax: h, final: [], partIndex: -1,
  };
}

/** Designer element a piece belongs to (see PartOut.select). */
function selectOf(pc: Piece): string {
  switch (pc.role) {
    case 'laag':
      return 'layers';
    case 'base':
      return 'base';
    case 'cover':
      return 'socket';
    case 'cap':
    case 'canopy':
    case 'topcap':
      return 'canopy';
    case 'disc':
      return 'tube';
    case 'kap2':
      return 'closed';
    default:
      return pc.spec && pc.spec.slot > 0 ? `seg:${pc.spec.slot}` : 'lamp';
  }
}

/**
 * Filament suggestion of a piece: shades near the bulb are translucent PETG
 * (opaque PETG when "dekkend"), fluted rings translucent, opaque decorative
 * parts matte PLA. Without a choice the user's own filament is used.
 */
function materialOf(pc: Piece): { material?: string; purpose?: 'lamp' } {
  if (pc.role === 'disc' || pc.role === 'base' || pc.role === 'cover' || pc.role === 'cap') return pc.material ? { material: pc.material } : {};
  const m = pc.role === 'laag' ? (pc.layer?.mat ?? 'helder') : (pc.spec?.mat ?? 'auto');
  if (pc.role === 'kap' || pc.role === 'laag' || pc.role === 'lamel' || pc.role === 'kap2') return { material: m === 'mat' ? 'petg-hf' : 'petg-translucent', purpose: 'lamp' };
  if (m === 'helder' || (m === 'auto' && pc.spec?.shape === 'ribring')) return { material: 'petg-translucent' };
  if (m === 'mat') return { material: 'pla-matte' };
  return {};
}

// ---------------------------------------------------------------------------
// Body profiles (stack coordinates, z = 0 at the bottom of the body)

interface Ctx {
  pendant: boolean;
  socket: Socket;
  texDepth: number;
  shadeWall: number;
  baseShape: string;
  layers: LayerSetup;
  /** More than one layer in the kap. */
  layered: boolean;
  /** Plain bore of parts on the tube, smallest outer radius of a solid part. */
  bore: number;
  core: number;
  /** Printed screw tube and the socket click (null: bought M10 tube). */
  tube: TubeSys | null;
  click: Click | null;
  closed: ClosedSetup | null;
  shellWall: number;
  shellVase: boolean;
  /** How the kap and its layers print (see KAP_PRINT). */
  kapMode: KapMode;
  /** Max. overhang as radius change per mm of height (1 = 45°). */
  slope: number;
}

/** Wall budget of a layer for the profile (thickest wall plus the relief). */
const layerWall = (s: LayerSpec, c: Ctx) => {
  const b = layerBudget(s, c.shadeWall);
  return b.thick + b.relief;
};

/** Smallest radius of a kap: room for the socket (and for every layer and gap; walls may lean 45°). */
function kapTopR(pc: Piece, c: Ctx) {
  // the socket (M10) or the click cup at the end of the printed tube hangs under the ceiling;
  // hidden vents: a wider gap around it, so the warm air reaches the channels in the ceiling
  const vent = c.closed?.vent === 'verborgen' ? HIDDEN.room : 0;
  const room = (c.click ? c.click.Rc + 1.5 : c.socket.d / 2 + 0.6) + vent;
  const tex = pc.pattern.min < 1 ? c.texDepth : 0;
  const topR = c.click ? room + c.shadeWall + tex + 0.5 : c.socket.d / 2 + 2 * c.shadeWall + 3 + vent;
  const spec = pc.spec;
  if (spec && spec.shape === 'kap' && spec.kap === 'geribbeld') {
    // fluted sleeve: the bottoms of its grooves (minus the wall) clear the socket and the inner layers
    const inner = c.layered ? c.layers.specs.slice(1) : [];
    const walls = inner.reduce((a, q) => a + (isShaded(q) ? layerWall(q, c) : c.shadeWall + c.texDepth), 0);
    const need = inner.length ? (c.click ? room : c.socket.d / 2 + 4) + 1.42 * (walls + inner.length * c.layers.gap) : room + 0.5;
    return (need + c.shadeWall + 0.3) / (1 - fluteDepthFrac(spec.v));
  }
  if (!pc.layer) return topR;
  const L = c.layered ? c.layers.specs : [pc.layer];
  const walls = L.reduce((a, q) => a + (isShaded(q) ? layerWall(q, c) : c.shadeWall + c.texDepth), 0);
  return Math.max(topR, (c.click ? room : c.socket.d / 2 + 4) + 1.42 * (walls + (L.length - 1) * c.layers.gap));
}

/**
 * Fluted kap (ribbed glass sleeve) in stack coordinates: a round envelope at
 * the rib tops with the inner radius at the bottom of the grooves, a solid
 * ceiling plate (the real fluted solid is made by `sleeveSolid`).
 */
function flutedSamples(pc: Piece, c: Ctx): LatheSample[] {
  const f = pc.flute!;
  const h = pc.h;
  const open = h - pc.ceil;
  const inner = sleeveInnerMin(f, c.shadeWall);
  const out: LatheSample[] = [
    { z: 0, o: f.R, i: inner, tex: 0, wall: c.shadeWall, follow: true },
    { z: open, o: f.R, i: inner, tex: 0, wall: c.shadeWall, follow: true },
    ...sampleRange(Math.min(h, open + 0.01), h, DZ, (z) => ({ o: f.R, i: pc.recessTop && z > h - RECESS.depth ? Math.max(c.bore, RECESS.r0 - (h - z)) : c.bore, tex: 0, wall: SOLID_WALL })),
  ];
  return c.pendant ? out : mirrorSamples(out);
}

/**
 * Samples of a thin shade with a ceiling (canonical: open rim at z = 0, top
 * of the ceiling at z = h). The cavity ends exactly at h - ceil, so a nested
 * layer can touch the ceiling from below without overlapping.
 */
function shellSamples(pc: Piece, c: Ctx, radius: (z: number) => number, tex: number): LatheSample[] {
  const h = pc.h;
  const open = h - pc.ceil;
  const shaded = !!pc.layer && isShaded(pc.layer);
  const wall = pc.layer && shaded ? layerWall(pc.layer, c) : c.shadeWall;
  const anchored = Number.isFinite(pc.anchorR);
  const flange = anchored ? POST_HOLE + 4 : -1;
  const lower = sampleRange(0, open, DZ, (z) => {
    const fl = z <= flange;
    // shaded: the pattern fades out toward the ceiling and the flange of the posts
    const t = !shaded ? tex : fl ? 0 : clamp((open - z) / 3, 0, 1) * (anchored ? clamp((z - flange) / 4, 0, 1) : 1);
    return { o: radius(z), i: fl ? pc.anchorR : Infinity, tex: t, wall: fl ? c.shadeWall : wall, follow: !fl };
  });
  const top = sampleRange(Math.min(h, open + 0.01), h, DZ, (z) => {
    const i = pc.recessTop && z > h - RECESS.depth ? Math.max(c.bore, RECESS.r0 - (h - z)) : c.bore;
    return { o: radius(z), i, tex: shaded ? 0 : tex, wall: SOLID_WALL };
  });
  const out = [...lower, ...top];
  return c.pendant ? out : mirrorSamples(out);
}


function bodySamples(pc: Piece, c: Ctx): LatheSample[] {
  const h = pc.h;
  const s = pc.spec;
  switch (pc.role) {
    case 'seg': {
      const spec = s!;
      const R = spec.D / 2;
      const raw = shapeRadius(spec);
      const ring = ringFactor(spec, c.texDepth, R);
      const minO = c.core / pc.pattern.min;
      const tex = pc.pattern.min < 1 ? 1 : 0;
      return sampleRange(0, h, DZ, (z) => {
        const zz = spec.flip ? h - z : z;
        return { o: Math.max(minO, raw(zz) * ring(z)), i: c.bore, tex, wall: SOLID_WALL };
      });
    }
    case 'kap': {
      const spec = s!;
      const topR = kapTopR(pc, c);
      const raw = kapRadius(spec, topR);
      const ring = pc.layer && isShaded(pc.layer) ? () => 1 : ringFactor(spec, c.texDepth, spec.D / 2);
      const tex = pc.pattern.min < 1 ? 1 : 0;
      if (pc.flute) return flutedSamples(pc, c);
      if (pc.layer) return shellSamples(pc, c, (z) => raw(z) * ring(z), tex);
      const flange = POST_HOLE + 4;
      const seam = pc.seam;
      const open = h - pc.ceil;
      const at = (z: number): Omit<LatheSample, 'z'> => {
        const ceiling = z > open;
        let i = ceiling ? c.bore : z <= flange ? pc.anchorR : Infinity;
        // closed lamp: a thick band at the rim carries the threaded neck, opening out at 45°; plain (no texture) at the seam
        if (seam && !ceiling) i = Math.min(i, seam.neckIn + z);
        return { o: raw(z) * ring(z), i, tex: seam ? tex * smoothstep(4, 9, z) : tex, wall: ceiling ? SOLID_WALL : c.shadeWall };
      };
      // pendant: rim at the bottom; table lamp: the bowl opens upward. The ceiling face is flat (whatever rests on it)
      const out = [...sampleRange(0, open, DZ, at), ...sampleRange(Math.min(h, open + 0.01), h, DZ, at)];
      return c.pendant ? out : mirrorSamples(out);
    }
    case 'laag':
      return shellSamples(pc, c, pc.profile!, 0);
    case 'lamel': {
      const spec = s!;
      const R = spec.D / 2;
      const w = Math.max(lerp(8, 0.45 * R, spec.v), 6);
      const inner = Math.max(4, Math.min(R - w, pc.anchorR));
      const ring = ringFactor(spec, c.texDepth, R);
      const rf = Math.min(h / 2, 1.5);
      const tex = pc.pattern.min < 1 ? 1 : 0;
      return sampleRange(0, h, Math.min(DZ, h / 8), (z) => {
        const d = Math.min(z, h - z);
        const o = d >= rf ? R : R - rf + Math.sqrt(Math.max(0, rf * rf - (rf - d) ** 2));
        return { o: o * ring(z), i: inner, tex, wall: 1.5 };
      });
    }
    case 'base': {
      const R = pc.spec!.D / 2;
      // printed upside down: the wall may widen at most 45° toward the table (steps get 45° chamfers)
      const top = Math.max(c.core + 4, R - (c.baseShape === 'trap' ? 0.45 : 0.95) * h, c.tube ? c.tube.hubR + 6 : 0);
      // printed tube: the threaded hub is added to a plain hole in the top
      const hole = c.tube ? c.tube.R + c.tube.c + 0.6 : BORE_R;
      const radius = (z: number) => {
        const t = z / h;
        switch (c.baseShape) {
          case 'kegel':
            return lerp(R, top, t);
          case 'koepel':
            return Math.max(top, R * Math.sqrt(Math.max(0, 1 - t * t)));
          case 'trap': {
            const N = 3;
            return R - ((R - top) * Math.min(N - 1, Math.floor(t * N))) / (N - 1);
          }
          default: {
            const rf = Math.min(h / 2, (R - c.core) * 0.8, 14);
            const d = h - z;
            return d >= rf ? R : R - rf + Math.sqrt(Math.max(0, rf * rf - (rf - d) ** 2));
          }
        }
      };
      return sampleRange(0, h, DZ, (z) => {
        const chamfer = Math.max(0, 0.8 - z);
        if (z >= h - BASE.top) return { o: radius(z), i: hole, tex: 0, wall: SOLID_WALL };
        return { o: radius(z) - chamfer, i: Infinity, tex: 0, wall: z < BASE.rimH ? BASE.rimW : BASE.wall };
      });
    }
    case 'cover': {
      const R = c.socket.d / 2 + COVER.gap + COVER.wall;
      const out = sampleRange(0, h, DZ, (z) => ({
        o: R - Math.max(0, 0.6 - (h - z)),
        i: z < COVER.floor ? BORE_R : c.socket.d / 2 + COVER.gap,
        tex: 0,
        wall: z < COVER.floor ? SOLID_WALL : COVER.wall,
      }));
      // the floor rests on the stack: at the bottom of a table lamp, on top for a pendant
      return c.pendant ? mirrorSamples(out) : out;
    }
    case 'cap': {
      const rf = 8;
      return sampleRange(0, h, DZ, (z) => {
        const d = h - z;
        const o = d >= rf ? CAP.r : CAP.r - rf + Math.sqrt(Math.max(0, rf * rf - (rf - d) ** 2));
        return { o, i: z >= h - CAP.top ? CAP.holeR : CAP.cavityR, tex: 0, wall: 2 };
      });
    }
    case 'canopy': {
      const R = pc.spec!.D / 2;
      const rf = Math.min(h / 2, 10);
      return sampleRange(0, h, DZ, (z) => {
        const o = z >= rf ? R : R - rf + Math.sqrt(Math.max(0, rf * rf - (rf - z) ** 2));
        return { o, i: z < CANOPY.floor ? (c.tube ? CANOPY.cable : BORE_R) : Infinity, tex: 0, wall: z < CANOPY.floor ? SOLID_WALL : CANOPY.wall };
      });
    }
    default:
      return [];
  }
}

/** Body plus the centring cones, in stack coordinates. */
function stackSamples(pc: Piece, c: Ctx): LatheSample[] {
  const body = bodySamples(pc, c);
  const h = pc.h;
  // a spigot rises from the face: pull the body's edge sample just inside, so nothing pokes past the face
  if (pc.faces[0] === 'spigot') body[0].z = 0.02;
  if (pc.faces[1] === 'spigot') body[body.length - 1].z = h - 0.02;
  for (const q of body) {
    if (pc.faces[0] === 'recess' && q.z < RECESS.depth) q.i = Math.max(q.i, RECESS.r0 - q.z);
    if (pc.faces[1] === 'recess' && q.z > h - RECESS.depth) q.i = Math.max(q.i, RECESS.r0 - (h - q.z));
  }
  const spig = (z0: number, z1: number, r: (z: number) => number) => sampleRange(z0, z1, 0.2, (z) => ({ o: r(z), i: BORE_R, tex: 0, wall: SPIGOT_WALL }));
  const k = (SPIGOT.r0 - SPIGOT.r1) / SPIGOT.h;
  const below = pc.faces[0] === 'spigot' ? spig(-SPIGOT.h, 0, (z) => SPIGOT.r0 + k * z) : [];
  const above = pc.faces[1] === 'spigot' ? spig(h, h + SPIGOT.h, (z) => SPIGOT.r0 - k * (z - h)) : [];
  const all = [...below, ...body, ...above];
  pc.zmin = all[0].z;
  pc.zmax = all[all.length - 1].z;
  return all;
}

const toPrint = (s: LatheSample[], flipped: boolean, zmin: number) =>
  flipped ? mirrorSamples(s).map((q) => ({ ...q, z: q.z - zmin })) : s.map((q) => ({ ...q, z: q.z - zmin }));

/** Final samples back in stack coordinates (ascending). */
function stackFinal(pc: Piece): LatheSample[] {
  return pc.flipped ? mirrorSamples(pc.final).map((q) => ({ ...q, z: q.z + pc.zmin })) : pc.final.map((q) => ({ ...q, z: q.z + pc.zmin }));
}

function finish(pc: Piece, c: Ctx) {
  const s = stackSamples(pc, c);
  const pp = toPrint(s, pc.flipped, pc.zmin);
  pc.final = pc.closing ? closingFinal(pc, pp, c) : printable(pp, pc.pattern, pc.minInner, c.slope, { blend: blendOf(pc) });
  const raw = Math.max(...s.map((q) => q.o));
  pc.shrunk = Math.max(...pc.final.map((q) => q.o)) / raw;
  if (pc.flute) {
    // ceiling plate on the bed, the fluted wall up to the rim (the long ribs of a scalloped rim included)
    const top = pc.final[pc.final.length - 1].z;
    pc.sleeve = { f: pc.flute, wall: c.shadeWall, ceil: pc.ceil, bore: c.bore, top, scallop: Math.min(pc.spec!.scallop ?? 0, top - pc.ceil - 10) };
  }
}

/**
 * Final samples of a kap that closes in again (print coordinates, ceiling on
 * the bed): cut at the widest point with each half printable on its own, or
 * the exact shape for printing with support (and where it hangs over).
 */
function closingFinal(pc: Piece, pp: LatheSample[], c: Ctx): LatheSample[] {
  const cl = pc.closing!;
  const top = pp[pp.length - 1].z;
  const open = (z: number) => z > pc.ceil + 0.5;
  const thin = { both: true, blend: blendOf(pc) };
  if (cl.mode === 'druppel') {
    // one piece, a thin wall that never hangs over more than the max. angle either way (teardrop cones)
    const out = printable(pp, pc.pattern, pc.minInner, c.slope, thin);
    cl.trimmed = 1 - Math.max(...out.map((q) => q.o)) / Math.max(...pp.map((q) => q.o));
    return out;
  }
  if (cl.mode === 'delen') {
    // the cut stays clear of the ceiling, of the rim (post holes) and leaves room for the collar
    const lo = pc.ceil + 8;
    const hi = top - JOINT.L - 4 - (Number.isFinite(pc.anchorR) ? POST_HOLE + 4 : 0);
    if (lo <= hi) {
      const zs = clamp(top - cl.zw, lo, hi);
      cl.zs = zs;
      const out = printableSplit(pp, pc.pattern, pc.minInner, zs, c.slope, thin);
      cl.trimmed = 1 - Math.max(...out.map((q) => q.o)) / Math.max(...pp.map((q) => q.o));
      return out;
    }
    cl.mode = 'support';
    cl.zs = undefined;
  }
  const out = printable(pp, pc.pattern, pc.minInner, c.slope, { free: open });
  const plain = printable(pp, pc.pattern, pc.minInner, c.slope);
  const zones: [number, number][] = [];
  for (let k = 0; k < out.length; k++) {
    const over = Math.abs(plain[k].o - out[k].o) > 0.3 || Math.abs(plain[k].i - out[k].i) > 0.3;
    if (!over) continue;
    const last = zones[zones.length - 1];
    if (last && out[k].z - last[1] < 2) last[1] = out[k].z;
    else zones.push([out[k].z, out[k].z]);
  }
  cl.zones = zones.filter((zn) => zn[1] - zn[0] > 0.5);
  return out;
}

/** How much material printing in an orientation would add or remove (mm³). */
function orientationCost(pc: Piece, c: Ctx, flipped: boolean) {
  const s = bodySamples(pc, c);
  const p = toPrint(s, flipped, 0);
  const q = printable(p, pc.pattern, pc.minInner, c.slope);
  let cost = 0;
  for (let k = 0; k < p.length - 1; k++) {
    const dz = p[k + 1].z - p[k].z;
    cost += Math.abs(p[k].o ** 2 - q[k].o ** 2) * dz;
    const pi = Number.isFinite(p[k].i) ? p[k].i : q[k].i;
    cost += Math.abs(pi ** 2 - q[k].i ** 2) * dz;
  }
  return cost;
}

/** Print matrix: print coordinates → world. */
const placeMatrix = (pc: Piece): M4 => (pc.flipped ? mul(translation(0, 0, pc.z0 + pc.zmax), rotX(180)) : translation(0, 0, pc.z0 + pc.zmin));

/**
 * Radii [lo, hi] where a face holds a post hole of radius r: solid material
 * from the face to the hole depth (plus a floor), clear of the tube.
 */
function postWindow(pc: Piece, face: 0 | 1, r: number, bore: number): [number, number] {
  const s = stackFinal(pc);
  const depth = POST_HOLE + r + 1;
  const za = face === 0 ? 0 : pc.h - depth;
  const zb = face === 0 ? depth : pc.h;
  if (zb - za > pc.h + 1e-6 || depth > pc.hub[face] + 1e-6) return [Infinity, -Infinity];
  let lo = bore + 4 + r;
  let hi = Infinity;
  const fmin = pc.pattern.min;
  for (let z = za; z <= zb + 1e-9; z += 0.25) {
    const o = sampleAt(s, z, 'o');
    const i = sampleAt(s, z, 'i');
    hi = Math.min(hi, o * (pc.role === 'seg' || pc.role === 'lamel' || pc.role === 'kap' ? fmin : 1) - r - (pc.role === 'disc' ? DISC.edge + 0.6 : 1.2));
    lo = Math.max(lo, i + r + 1.2);
  }
  return [lo, hi];
}

// ---------------------------------------------------------------------------
// Layered shades

/** Patterned mesh of a shade layer; replaces the round envelope in `final`. */
function shadeUp(pc: Piece, c: Ctx, notes: string[]) {
  const spec = pc.layer!;
  const s = pc.final;
  const H = s[s.length - 1].z;
  // ceiling on the bed: the open wall starts at the ceiling thickness
  const geo = { R: Math.max(...s.map((q) => q.o)), z0: pc.ceil, H, wall: c.shadeWall };
  const f = layerField(spec, geo, pc.name);
  notes.push(...f.notes);
  const cl = pc.closing;
  pc.grid = shadeGrid(s, f.field, pc.minInner, c.slope, cl ? (cl.mode === 'druppel' ? { both: true } : cl.zs !== undefined ? { split: cl.zs, both: true } : { free: (z) => z > pc.ceil + 0.5 }) : {});
  const env = gridEnvelope(pc.grid);
  pc.final = env;
  const plain = (za: number, zb: number) => {
    if (za < pc.ceil + 2 || zb > H - 2.5) return false;
    for (const q of env) if (q.z >= za && q.z <= zb && !q.follow) return false;
    return true;
  };
  const h = layerHoles(spec, geo, pc.name, (z) => sampleAt(env, z, 'o'), plain);
  notes.push(...h.notes);
  pc.openings = h.holes;
}

/** Stack range of the cavity of a shade (below / above its ceiling). */
const cavity = (pc: Piece, c: Ctx): [number, number] => (c.pendant ? [0, pc.h - pc.ceil] : [pc.ceil, pc.h]);

/** Outer radius of a nested layer: the inner wall of the layer around it, minus the gap (square to the wall). */
function innerProfile(prev: Piece, pc: Piece, c: Ctx): (z: number) => number {
  const ps = stackFinal(prev);
  const [lo, hi] = cavity(prev, c);
  // stay off the ceiling face, where the inner radius jumps to the tube
  const a = lo + (c.pendant ? 0.3 : 2);
  const b = hi - (c.pendant ? 2 : 0.3);
  const iAt = (zs: number) => sampleAt(ps, clamp(zs, a, b), 'i');
  return (zc) => {
    const zs = (c.pendant ? pc.z0 + zc : pc.z0 + pc.h - zc) - prev.z0;
    let m = Infinity;
    for (let d = -1.5; d <= 1.5; d += 0.5) m = Math.min(m, iAt(zs + d));
    const slope = (iAt(zs + 1.5) - iAt(zs - 1.5)) / 3;
    return m - c.layers.gap * clamp(Math.sqrt(1 + slope * slope), 1, 2);
  };
}

/** The nested layer must keep the gap to the layer around it everywhere. */
function checkGap(prev: Piece, pc: Piece, c: Ctx) {
  const ps = stackFinal(prev);
  const cs = stackFinal(pc);
  const [lo, hi] = cavity(prev, c);
  const shift = pc.z0 - prev.z0;
  const want = c.layers.gap * 0.9 - 0.05;
  let worst = Infinity;
  for (const q of cs) {
    const zs = q.z + shift;
    if (zs > lo + 0.05 && zs < hi - 0.05) worst = Math.min(worst, sampleAt(ps, zs, 'i') - q.o);
  }
  for (const q of ps) {
    const zl = q.z - shift;
    if (q.z > lo + 0.05 && q.z < hi - 0.05 && zl >= cs[0].z && zl <= cs[cs.length - 1].z) worst = Math.min(worst, q.i - sampleAt(cs, zl, 'o'));
  }
  if (worst < want) {
    throw new UserError(`Te weinig ruimte tussen ${prev.name.replace(/^\d+\. /, '')} en ${pc.name.replace(/^\d+\. /, '')} (${Math.max(0, worst).toFixed(1)} mm i.p.v. ${c.layers.gap} mm). Maak de kap breder, de tussenruimte kleiner of neem minder lagen.`);
  }
}

function buildLayers(kap: Piece, c: Ctx, hasChain: boolean, notes: string[]): Piece[] {
  if (kap.layer && isShaded(kap.layer)) shadeUp(kap, c, notes);
  if (!c.layered) return [];
  const out: Piece[] = [];
  const openDepth = kap.h - kap.ceil;
  const slot = kap.spec!.slot;
  const n = c.layers.count;
  let prev = kap;
  // from the top of the kap (pendant) or its floor (table): the ceilings stack on the tube
  let used = kap.ceil;
  for (const spec of c.layers.specs.slice(1)) {
    let len = spec.len;
    if (hasChain && len > 1) {
      len = 1;
      notes.push(`Laag ${spec.index}: niet langer dan de buitenste kap, want de lamellen hangen aan de rand.`);
    }
    const h = kap.ceil + len * openDepth - used;
    if (h < LAYER_CEIL + 15) throw new UserError(`Laag ${spec.index} van de kap wordt te kort (${Math.max(0, h - LAYER_CEIL).toFixed(0)} mm open wand). Maak hem langer of de kap hoger.`);
    const pc = newPiece('laag', `${slot}. Kap laag ${spec.index}${spec.index === n ? ' (binnen)' : ''}`, spec.color, h);
    pc.layer = spec;
    pc.ceil = LAYER_CEIL;
    // the printed tube centres every ceiling itself: no centring cones
    pc.recessTop = !c.tube;
    pc.spigotIn = spec.index < n && !c.tube;
    pc.minInner = c.bore;
    pc.flipped = c.pendant;
    pc.z0 = c.pendant ? kap.z0 + kap.h - used - h : kap.z0 + used;
    pc.profile = innerProfile(prev, pc, c);
    finish(pc, c);
    shadeUp(pc, c, notes);
    checkGap(prev, pc, c);
    out.push(pc);
    prev = pc;
    used += LAYER_CEIL;
  }
  return out;
}

/** Solid of a turned part: patterned shade or lathe, plus the centring cone and the openings of a layer. */
function shellSolid(M: ManifoldToplevel, pc: Piece): Manifold {
  let solid = pc.sleeve ? sleeveSolid(M, pc.sleeve) : pc.grid ? gridSolid(M, pc.grid) : latheSolid(M, pc.final, pc.pattern);
  if (pc.spigotIn) {
    // on the cavity side of the ceiling (print coordinates: ceiling on the bed)
    const k = (SPIGOT.r0 - SPIGOT.r1) / SPIGOT.h;
    const cone = M.Manifold.cylinder(SPIGOT.h + 0.05, SPIGOT.r0 + 0.05 * k, SPIGOT.r1, 64).translate([0, 0, pc.ceil - 0.05]);
    const bore = M.Manifold.cylinder(SPIGOT.h + 2, BORE_R, BORE_R, 48).translate([0, 0, pc.ceil - 1]);
    solid = M.Manifold.union([solid, cone.subtract(bore)]);
  }
  if (pc.openings?.length) {
    const env = pc.final;
    const cutters = pc.openings.map((hole) => {
      const vs = hole.poly.map((q) => q[1]);
      const za = hole.z + Math.min(...vs);
      const zb = hole.z + Math.max(...vs);
      let lo = Infinity;
      let hi = 0;
      for (let z = za; z <= zb + 0.25; z += 0.5) {
        lo = Math.min(lo, sampleAt(env, Math.min(z, zb), 'i'));
        hi = Math.max(hi, sampleAt(env, Math.min(z, zb), 'o'));
      }
      const rc = sampleAt(env, hole.z, 'o');
      const pts: [number, number, number][] = [];
      for (const [sx, v] of hole.poly) {
        const a = hole.th + sx / rc;
        for (const r of [lo - 0.8, hi + 0.8]) pts.push([r * Math.cos(a), r * Math.sin(a), hole.z + v]);
      }
      return M.Manifold.hull(pts);
    });
    solid = solid.subtract(M.Manifold.compose(cutters));
  }
  return solid;
}

// ---------------------------------------------------------------------------
// Vase mode for the kap and its layers

/**
 * The longest z range (print coordinates, ceiling on the bed) above the
 * ceiling where the wall of a kap or layer is one line thin: no flange,
 * threaded band or centring cone. Null when there is none.
 */
function thinZone(pc: Piece, c: Ctx): [number, number] | null {
  const s = pc.final;
  const shaded = !!pc.layer && isShaded(pc.layer);
  const base = (shaded ? layerWall(pc.layer!, c) : c.shadeWall) + (pc.flute ? pc.flute.depth : 0) + 0.5;
  const lo = pc.ceil + (pc.spigotIn ? SPIGOT.h + 0.3 : 0);
  let best: [number, number] | null = null;
  let from = -1;
  for (let k = 0; k <= s.length; k++) {
    const q = s[k];
    const thin = !!q && q.z > lo + 0.01 && q.o - q.i <= base + q.tex * c.texDepth;
    if (thin && from < 0) from = Math.max(lo, k > 0 ? s[k - 1].z : q.z);
    if (!thin && from >= 0) {
      const to = s[k - 1].z;
      if (!best || to - from > best[1] - best[0]) best = [from, to];
      from = -1;
    }
  }
  return best && best[1] - best[0] > 5 ? best : null;
}

/** Does every slice of the solid at these heights have one outer contour (what spiral vase prints)? */
function oneLoop(solid: Manifold, zs: number[]): boolean {
  for (const z of zs) {
    let outer = 0;
    for (const poly of solid.slice(z).toPolygons()) {
      let a = 0;
      for (let k = 0; k < poly.length; k++) {
        const p0 = poly[k];
        const p1 = poly[(k + 1) % poly.length];
        a += p0[0] * p1[1] - p1[0] * p0[1];
      }
      if (a > 1e-3) outer++;
    }
    if (outer !== 1) return false;
  }
  return true;
}

interface WallPlan {
  slicer?: SlicerHints;
  estimate?: Estimate;
  /** 'spiraal', 'eenwand' or 'gewoon' as it prints. */
  mode: KapMode;
  /** Spiral: bottom layers; one wall: the range. */
  bottom?: number;
  zone?: [number, number];
}

/**
 * How a kap or layer prints in the chosen mode: spiral vase (a plate of its
 * own: the flat ceiling as bottom layers, one outer loop above), one wall in
 * a height range above the ceiling, or plain. `zone` overrides the thin range
 * (the halves of a split kap), `spiral` false when the part cannot spiral.
 */
function wallPlan(pc: Piece, solid: Manifold, c: Ctx, opts: { zone?: [number, number] | null; spiral?: boolean } = {}): WallPlan {
  if (c.kapMode === 'gewoon') return { mode: 'gewoon' };
  const zone = opts.zone !== undefined ? opts.zone : thinZone(pc, c);
  const top = pc.final[pc.final.length - 1].z;
  const line = c.shadeWall;
  if (c.kapMode === 'spiraal' && opts.spiral !== false && zone && zone[0] <= pc.ceil + 0.3 && zone[1] >= top - 0.3 && !pc.seam && !pc.openings?.length && !Number.isFinite(pc.anchorR)) {
    const h = zone[1] - zone[0];
    // a scalloped rim or anything near the top would split into islands: check up to the rim
    if (oneLoop(solid, [0.1, 0.35, 0.6, 0.85, 0.97, 0.995].map((t) => zone[0] + 0.5 + t * (h - 1)))) {
      const bottom = Math.ceil(pc.ceil / VASE.layer - 1e-6);
      return { mode: 'spiraal', slicer: { spiral: { bottom, line } }, estimate: 'thin', bottom };
    }
  }
  if (!zone) return { mode: 'gewoon' };
  return { mode: 'eenwand', slicer: { oneWall: [{ from: zone[0], to: zone[1], line }] }, estimate: 'thin', zone };
}

const planLabel = (w: WallPlan) => (w.mode === 'spiraal' ? ' · spiraalvaas' : w.mode === 'eenwand' ? ' · één wand' : '');

// ---------------------------------------------------------------------------
// Clearance between the bulb and the printed parts (everything is coaxial,
// so this is a 2D problem in the r–z half-plane)

interface Outline {
  name: string;
  pts: [number, number][];
  s: LatheSample[];
  z0: number;
}

function outlineOf(pc: Piece): Outline {
  const s = simplifySamples(stackFinal(pc), 0.1).map((q) => ({ ...q, z: q.z + pc.z0 }));
  const pts: [number, number][] = [];
  const add = (a: [number, number], b: [number, number]) => {
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1])));
    for (let k = 0; k <= n; k++) pts.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  };
  for (let k = 0; k < s.length - 1; k++) {
    add([s[k].o, s[k].z], [s[k + 1].o, s[k + 1].z]);
    add([s[k].i, s[k].z], [s[k + 1].i, s[k + 1].z]);
  }
  add([s[0].i, s[0].z], [s[0].o, s[0].z]);
  const e = s[s.length - 1];
  add([e.i, e.z], [e.o, e.z]);
  return { name: pc.name, pts, s, z0: pc.z0 };
}

function clearanceTo(o: Outline, glass: { r: (t: number) => number; length: number }, mouth: number, dir: 1 | -1): number {
  const zLo = o.s[0].z;
  const zHi = o.s[o.s.length - 1].z;
  const bulb: [number, number][] = [];
  for (let t = 0; t <= glass.length; t += 1) bulb.push([glass.r(t), mouth + dir * t]);
  bulb.push([0, mouth + dir * glass.length]);
  // overlap: the glass inside the part's material, or the part inside the glass
  for (const [r, z] of bulb) {
    if (z < zLo || z > zHi) continue;
    if (r >= sampleAt(o.s, z, 'i') - 1e-6 && r <= sampleAt(o.s, z, 'o') + 1e-6) return -1;
  }
  for (const [r, z] of o.pts) {
    const t = (z - mouth) * dir;
    if (t >= 0 && t <= glass.length && r < glass.r(t)) return -1;
  }
  let best = Infinity;
  for (const [br, bz] of bulb)
    for (const [r, z] of o.pts) {
      const d = (br - r) ** 2 + (bz - z) ** 2;
      if (d < best) best = d;
    }
  return Math.sqrt(best);
}

// ---------------------------------------------------------------------------
// Extra solids

function postHoleCutter(M: ManifoldToplevel, r: number): Manifold {
  return M.Manifold.union([
    // overlapping pieces: touching ones leave a zero-thickness skin inside the hole
    M.Manifold.cylinder(POST_HOLE + 0.05, r, r, 24).translate([0, 0, -0.02]),
    M.Manifold.cylinder(r, r, 0.05, 24).translate([0, 0, POST_HOLE]),
  ]);
}

function pinSolid(M: ManifoldToplevel, r: number, L: number): Manifold {
  const c = Math.min(0.5, r / 3);
  return M.Manifold.union([
    M.Manifold.cylinder(c, r - c, r, 24),
    M.Manifold.cylinder(L - 2 * c, r, r, 24).translate([0, 0, c - 0.001]),
    M.Manifold.cylinder(c, r, r - c, 24).translate([0, 0, L - c - 0.002]),
  ]);
}

function lidSolid(M: ManifoldToplevel, r: number, screwR: number, angles: number[], felt: boolean): Manifold {
  const t = BASE.lidT;
  const segs = Math.round(clamp((TAU * r) / 1.5, 96, 360));
  let lid = M.Manifold.union([M.Manifold.cylinder(0.6, r - 0.6, r, segs), M.Manifold.cylinder(t - 0.6, r, r, segs).translate([0, 0, 0.599])]);
  const cut: Manifold[] = [];
  // printed underside up: z = 0 is the top of the lid (against the base), z = t the underside with the countersinks
  for (const a of angles) {
    // the lid is printed upside down (y mirrored), like the base
    const x = screwR * Math.cos(a);
    const y = -screwR * Math.sin(a);
    cut.push(M.Manifold.cylinder(t + 0.2, 1.7, 1.7, 20).translate([x, y, -0.1]));
    cut.push(M.Manifold.cylinder(1.6 + 0.01, 1.7, 3.3, 20).translate([x, y, t - 1.6]));
  }
  if (felt) {
    const fr = Math.max(12, Math.min(0.72 * r, r - 13));
    for (let k = 0; k < 4; k++) {
      const a = TAU / 8 + (k * TAU) / 4;
      cut.push(M.Manifold.cylinder(1.21, 10.25, 10.25, 40).translate([fr * Math.cos(a), fr * Math.sin(a), t - 1.2]));
    }
  }
  if (cut.length) lid = lid.subtract(M.Manifold.union(cut));
  return lid;
}

// ---------------------------------------------------------------------------
// Build


/** Filament for a solid part of this volume and area (2 walls + 15% infill, PETG). */
const solidGrams = (v: number, area: number) => ((Math.min(v, area * 0.84) + Math.max(0, v - area * 0.84) * 0.15) * 1.24) / 1000;

/** Outline of a plain ring (r between rIn and rOut, z between zA and zB) for the bulb clearance. */
function ringOutline(name: string, zA: number, zB: number, rIn: number, rOut: number): Outline {
  const s: LatheSample[] = [
    { z: zA, o: rOut, i: rIn, tex: 0, wall: 1 },
    { z: zB, o: rOut, i: rIn, tex: 0, wall: 1 },
  ];
  const pts: [number, number][] = [];
  for (let z = zA; z <= zB + 1e-9; z += 1) pts.push([rIn, z], [rOut, z]);
  for (let r = rIn; r <= rOut + 1e-9; r += 1) pts.push([r, zA], [r, zB]);
  return { name, pts, s, z0: zA };
}
/** The bulb's glass as a see-through mesh (scene only): a neck from the socket mouth widening into the globe. */
function bulbMesh(glass: { r: (t: number) => number; length: number }, mouth: number, dir: 1 | -1, segs = 48) {
  const n = Math.max(8, Math.ceil(glass.length / 2));
  const rings: [number, number][] = [];
  for (let k = 0; k < n; k++) {
    const t = (glass.length * k) / n;
    rings.push([Math.max(0.5, glass.r(t)), mouth + dir * t]);
  }
  const pos: number[] = [];
  for (const [r, z] of rings)
    for (let j = 0; j < segs; j++) {
      const a = (TAU * j) / segs;
      pos.push(r * Math.cos(a), r * Math.sin(a), z);
    }
  const base = pos.length / 3;
  pos.push(0, 0, mouth, 0, 0, mouth + dir * glass.length);
  const idx: number[] = [];
  for (let k = 0; k < rings.length - 1; k++)
    for (let j = 0; j < segs; j++) {
      const a = k * segs + j;
      const b = k * segs + ((j + 1) % segs);
      idx.push(a, b, b + segs, a, b + segs, a + segs);
    }
  const last = (rings.length - 1) * segs;
  for (let j = 0; j < segs; j++) {
    idx.push(base, (j + 1) % segs, j);
    idx.push(base + 1, last + j, last + ((j + 1) % segs));
  }
  return { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
}

/** Envelope of a shell: a hollow fluted ring is a plain cylinder with round rims (its flutes are made by `flutedShellSolid`). */
const shellSpec = (pc: Piece): SegSpec => (pc.flute ? { ...pc.spec!, shape: 'cilinder', v: 0, tex: 'glad' } : pc.spec!);

/** A hollow segment needs room for a disc hub at both ends. */
const SHELL_MIN_H = 2 * (DISC.nut - DISC.t) + 8;

/** Radius of a solid face of a part on the tube (stack face 0 = bottom, 1 = top), before the 45° pass. */
function faceRadius(pc: Piece, c: Ctx, face: 0 | 1): number {
  const s = bodySamples(pc, c);
  if (!s.length) return 0;
  const q = face === 0 ? s[0] : s[s.length - 1];
  return q.o * (pc.role === 'seg' || pc.role === 'kap' ? pc.pattern.min : 1);
}

/** Post radius of a posts spacer (as the posts loop computes it). */
const postRadius = (s: SegSpec) => lerp(4, 10, s.v) / 2;

/**
 * Printed tube: threaded discs where a hollow segment would otherwise stay
 * open (between two shells, next to posts, on a solid face too small for its
 * rim, at the socket end), clamp discs for the extra tube length. Then the
 * shells get room for the disc hubs and every disc its radius and grooves.
 */
function insertDiscs(all: Piece[], c: Ctx, extra: number, notes: string[]) {
  const s = c.tube!;
  const wall = c.shellWall;
  for (const pc of all) if (pc.role === 'shell') pc.shell = shellProfile(shellSpec(pc), c.texDepth, wall, { inMin: s.shellIn, hubs: [] }, c.slope);
  const isShell = (q: Piece | null) => !!q && q.role === 'shell';
  const rim = (q: Piece, f: 0 | 1) => q.shell!.rims[f];
  const tubeIdx = all.map((q, i) => (q.chain ? -1 : i)).filter((i) => i >= 0);
  const first = tubeIdx[0];
  const last = tubeIdx[tubeIdx.length - 1];
  const baseAt = c.pendant ? -1 : all.findIndex((q) => q.role === 'base');
  interface Slot {
    at: number;
    lo: Piece | null;
    up: Piece | null;
    clamp: boolean;
  }
  const slots: Slot[] = [];
  for (let k = first; k < last; k++) {
    const lo = all[k];
    const up = all[k + 1];
    if (k === baseAt && extra > 0) continue;
    let need = false;
    if (isShell(lo) && isShell(up)) need = true;
    else if ((isShell(lo) && up.role === 'posts') || (isShell(up) && lo.role === 'posts')) need = true;
    else if (isShell(lo)) need = faceRadius(up, c, 0) < rim(lo, 1).ro + DISC.edge;
    else if (isShell(up)) need = faceRadius(lo, c, 1) < rim(up, 0).ro + DISC.edge;
    if (need) slots.push({ at: k + 1, lo, up, clamp: false });
  }
  const R = c.click!.Rc;
  if (c.pendant) {
    // socket end at the bottom: the cup shoulder closes a small rim
    const b = all[first];
    if (isShell(b) && R < rim(b, 0).ro + DISC.edge) slots.push({ at: first, lo: null, up: b, clamp: false });
    if (extra > 0) slots.push({ at: last + 1, lo: all[last], up: null, clamp: true });
  } else {
    const t = all[last];
    if (isShell(t) && R < rim(t, 1).ro + DISC.edge) slots.push({ at: last + 1, lo: t, up: null, clamp: false });
    if (extra > 0 && baseAt >= 0 && baseAt < last) slots.push({ at: baseAt + 1, lo: null, up: all[baseAt + 1], clamp: true });
  }
  slots.sort((a, b) => b.at - a.at);
  const discs: { pc: Piece; lo: Piece | null; up: Piece | null }[] = [];
  for (const sl of slots) {
    const { lo, up } = sl;
    const posts = lo?.role === 'posts' ? lo : up?.role === 'posts' ? up : null;
    const t = posts ? POST_HOLE + postRadius(posts.spec!) + 0.15 + 2.2 : DISC.t;
    // colour of the larger neighbour (the disc is its visible flat face)
    const size = (q: Piece | null, f: 0 | 1) => (!q ? 0 : isShell(q) ? rim(q, f).ro : q.role === 'posts' ? 0 : faceRadius(q, c, f));
    const big = size(lo, 1) >= size(up, 0) ? lo ?? up : up ?? lo;
    const slotOf = (q: Piece | null) => (q?.spec && q.spec.slot > 0 ? q.spec.slot : null);
    const a = slotOf(up);
    const b = slotOf(lo);
    const name = sl.clamp ? 'Klemschijf' : a && b ? `Tussenschijf ${a}–${b}` : a ? `Schijf onder ${a}` : b ? `Schijf boven ${b}` : 'Schijf';
    const pc = newPiece('disc', name, big?.color ?? '#f2efe8', t);
    pc.material = big ? materialOf(big).material : undefined;
    pc.minInner = c.bore;
    // the hub (the rest of the nut) reaches into a shell: the one with the larger opening
    const roomUp = isShell(up) ? rim(up!, 0).ri : -1;
    const roomLo = isShell(lo) ? rim(lo!, 1).ri : -1;
    pc.hubLen = Math.max(0, s.nut - t);
    if (roomUp < 0 && roomLo < 0) pc.hubDir = c.pendant ? 1 : -1;
    else pc.hubDir = roomUp >= roomLo ? 1 : -1;
    if (pc.hubLen > 0 && (pc.hubDir === 1 ? isShell(up) : isShell(lo))) {
      const target = (pc.hubDir === 1 ? up : lo)!;
      (target.hubs ??= []).push({ face: pc.hubDir === 1 ? 0 : 1, r: s.hubR + 0.6, len: pc.hubLen + 0.3 });
    }
    all.splice(sl.at, 0, pc);
    discs.push({ pc, lo, up });
  }
  // shells with room for the hubs
  for (const pc of all) {
    if (pc.role !== 'shell') continue;
    pc.shell = shellProfile(shellSpec(pc), c.texDepth, wall, { inMin: s.shellIn, hubs: pc.hubs ?? [] }, c.slope);
    const grown = pc.shell.grown;
    for (const f of [0, 1] as const) {
      if (grown[f] > 1) notes.push(`${pc.name}: opening ${(f === 0) === c.pendant ? 'onder' : 'boven'} Ø${(2 * pc.shell.rims[f].ro).toFixed(0)} mm (ruimte voor de buis${pc.hubs?.some((h) => h.face === f) ? ' en de moer van de schijf' : ''}).`);
    }
  }
  // disc radius (covers both rims, room for posts) and the centring grooves for the rims
  for (const { pc, lo, up } of discs) {
    let r = s.hubR + 3;
    const grooves: Groove[] = [];
    const hw = grooveHW(wall);
    // stack face of the disc → face in print orientation (the hub is printed on top)
    const printFace = (f: 0 | 1): 0 | 1 => (pc.hubDir === 1 ? f : ((1 - f) as 0 | 1));
    if (isShell(lo)) {
      r = Math.max(r, rim(lo!, 1).ro + DISC.edge);
      grooves.push({ face: printFace(0), r: rim(lo!, 1).ro - wall / 2, hw });
    }
    if (isShell(up)) {
      r = Math.max(r, rim(up!, 0).ro + DISC.edge);
      grooves.push({ face: printFace(1), r: up!.shell!.rims[0].ro - wall / 2, hw });
    }
    const posts = lo?.role === 'posts' ? lo : up?.role === 'posts' ? up : null;
    if (posts) r = Math.max(r, posts.spec!.D / 2 + postRadius(posts.spec!) + 2.5);
    pc.discR = r;
    pc.grooves = grooves;
    pc.h = discThickness(pc.h, grooves);
    pc.hubLen = Math.max(0, s.nut - pc.h);
  }
  // solid faces that close a shell get a groove too
  for (let k = 0; k < all.length - 1; k++) {
    const lo = all[k];
    const up = all[k + 1];
    if (lo.chain || up.chain) continue;
    if (isShell(up) && (lo.role === 'seg' || lo.role === 'kap' || lo.role === 'base') && !(k === baseAt && extra > 0))
      (lo.grooves ??= []).push({ face: 1, r: rim(up, 0).ro - wall / 2, hw: grooveHW(wall) });
    if (isShell(lo) && (up.role === 'seg' || up.role === 'kap')) (up.grooves ??= []).push({ face: 0, r: rim(lo, 1).ro - wall / 2, hw: grooveHW(wall) });
  }
}

/** Radius a neighbour on the tube covers at its face against another part (stack face 0 = bottom, 1 = top). */
function coverRadius(nb: Piece, face: 0 | 1): number {
  if (nb.role === 'shell') return nb.shell!.rims[face].ro;
  if (nb.role === 'disc') return nb.discR ?? 0;
  if (nb.role === 'posts' || !nb.final.length) return 0;
  const s = stackFinal(nb);
  return sampleAt(s, face === 0 ? 0 : nb.h, 'o') * (nb.role === 'seg' ? nb.pattern.min : 1);
}

/**
 * Hidden vents through the kap ceiling: holes near the tube, a trench on the
 * cavity side over the cup / socket (out to the free gap around it) and a
 * 45° groove on the outer face that runs past the rim of the neighbouring part
 * (air leaves through the joint line). `cover` = radius the neighbour covers.
 */
function ceilingVentPlan(kap: Piece, c: Ctx, cover: number): CeilingVents {
  const s = stackFinal(kap);
  const pend = c.pendant;
  const faceR = sampleAt(s, pend ? kap.h : 0, 'o');
  const iCav = sampleAt(s, pend ? kap.h - kap.ceil - 0.5 : kap.ceil + 0.5, 'i');
  const h = HIDDEN;
  const rHole = c.bore + 1.2 + h.hole;
  const cupR = c.click ? c.click.Rc : c.socket.d / 2;
  const rTrench = Math.max(rHole + 1, Math.min(iCav - 0.3, cupR + 6));
  // a groove whenever the neighbour covers the holes (even in part); holes only open to the top next to a thin neck
  const rExit = cover > rHole - h.hole - 0.5 ? (Math.max(cover + 2, rHole + h.hole + 1) >= faceR - 1 ? faceR + 1 : Math.max(cover + 2, rHole + h.hole + 1)) : null;
  // stay clear of post holes in the ceiling face (print coordinates: a flipped kap is mirrored in y)
  const posts = kap.holes.filter((q) => q.face === (pend ? 1 : 0)).map((q) => ({ x: q.x, y: kap.flipped ? -q.y : q.y, r: q.r }));
  const reach = Math.max(rTrench, rExit ?? rHole + h.hole);
  const room = (th: number) => {
    let m = Infinity;
    for (const q of posts) {
      const t = clamp(q.x * Math.cos(th) + q.y * Math.sin(th), rHole - h.hole, reach);
      m = Math.min(m, Math.hypot(q.x - t * Math.cos(th), q.y - t * Math.sin(th)) - q.r - h.groove / 2 - 1);
    }
    return m;
  };
  // the regular pattern (10, or 12 / 8 between posts) and turn that keep the most vents clear of the posts
  let angles: number[] = [];
  for (const n of [h.n, 12, 8]) {
    let best = { phase: 0, score: -Infinity };
    for (let k = 0; k < 24; k++) {
      const phase = (k / 24) * (TAU / n);
      let score = Infinity;
      for (let j = 0; j < n; j++) score = Math.min(score, room(phase + (j * TAU) / n));
      if (score > best.score) best = { phase, score };
    }
    const keep = Array.from({ length: n }, (_, j) => best.phase + (j * TAU) / n).filter((th) => room(th) > 0);
    if (keep.length > angles.length) angles = keep;
    if (angles.length >= h.n) break;
  }
  return { angles, rHole, rTrench, rExit, ceil: kap.ceil };
}

/** Samples of a disc in print orientation (plate on the bed, hub up). */
function discSamples(pc: Piece, s: TubeSys): LatheSample[] {
  const t = pc.h;
  const hub = pc.hubLen ?? 0;
  const i = s.R + s.c;
  const out: LatheSample[] = [
    { z: 0, o: pc.discR!, i, tex: 0, wall: 1 },
    { z: t, o: pc.discR!, i, tex: 0, wall: 1 },
  ];
  if (hub > 0) out.push({ z: t + 1e-3, o: s.hubR, i, tex: 0, wall: 1 }, { z: t + hub, o: s.hubR, i, tex: 0, wall: 1 });
  return out;
}

/** Final samples (print orientation) of a shell or a disc; stack range for placement. */
function finishPrinted(pc: Piece, c: Ctx) {
  if (pc.role === 'shell') {
    const sh = pc.shell!;
    // the larger rim on the bed
    pc.flipped = sh.rims[1].ro > sh.rims[0].ro + 0.5;
    pc.zmin = 0;
    pc.zmax = sh.H;
    pc.final = toPrint(shellEnvelope(sh), pc.flipped, 0);
    pc.shrunk = sh.shrunk;
    return;
  }
  // disc: the plate is the stack piece, the hub reaches into a neighbour
  pc.flipped = pc.hubDir === -1;
  const hub = pc.hubLen ?? 0;
  pc.zmin = pc.flipped ? -hub : 0;
  pc.zmax = pc.flipped ? pc.h : pc.h + hub;
  pc.final = discSamples(pc, c.tube!);
  pc.hub = [pc.h, pc.h];
}

/** Print matrix with a turn about the axis (threads mesh): world = T · Rz(rot) · [Rx(180)] · print. */
function placeRot(pc: Piece): M4 {
  const z = pc.flipped ? pc.z0 + pc.zmax : pc.z0 + pc.zmin;
  const r = mul(translation(0, 0, z), rotZ(((pc.rot ?? 0) * 180) / Math.PI));
  return pc.flipped ? mul(r, rotX(180)) : r;
}

/** World z of the origin of a piece's print coordinates (for meshing threads). */
const printOrigin = (pc: Piece) => (pc.flipped ? pc.z0 + pc.zmax : pc.z0 + pc.zmin);

/** V-groove cutters in a turned part (print coordinates) for its stack faces. */
function grooveCuts(M: ManifoldToplevel, pc: Piece, segs: number): Manifold[] {
  return (pc.grooves ?? []).map((g) => {
    const faceZ = g.face === 0 ? 0 : pc.h;
    const zp = pc.flipped ? pc.zmax - faceZ : faceZ - pc.zmin;
    const inward = (g.face === 0 ? 1 : -1) * (pc.flipped ? -1 : 1);
    const pts: [number, number][] = [
      [Math.max(0.01, g.r - g.hw - 0.05), zp - inward * 0.05],
      [g.r + g.hw + 0.05, zp - inward * 0.05],
      [g.r, zp + inward * g.hw],
    ];
    if (inward < 0) pts.reverse();
    return M.CrossSection.ofPolygons([pts]).revolve(segs);
  });
}

function build(p: Params, ctx: Parameters<ToolDef['build']>[1]): BuildOutput {
  if (isPrinted(p) && bool(p, 'fitTest')) return buildFitTest(p, ctx);
  const { M, printer } = ctx;
  const isPendant = pendant(p);
  const { socket, bulb, key: bulbKey } = bulbOf(p);
  const count = clamp(Math.round(num(p, 'count')), 1, MAX_SEGMENTS);
  const specs = Array.from({ length: count }, (_, i) => specOf(p, i + 1));
  const kapSpec = specs.find((s) => s.shape === 'kap');
  const warnings: string[] = [];
  const tips: string[] = [];
  const notes: string[] = [];
  const tube = isPrinted(p) ? tubeSys(p) : null;
  const sockKey = SOCKETS[str(p, 'socket')] ? str(p, 'socket') : 'e27';
  if (tube && sockKey === 'g9') {
    throw new UserError('Een G9-fitting heeft geen schroefring om in de dop van de schroefbuis te klikken. Kies een E27- of E14-fitting met buitendraad, of zet Verbinding op "M10 draadbuis (gekocht)".');
  }
  const click = tube ? clickOf(fitDims(p, sockKey, notes), tube) : null;
  const fluted = !!kapSpec && kapSpec.kap === 'geribbeld';
  let closed = kapSpec ? closedOf(p) : null;
  if (closed && fluted) {
    notes.push('Dichte lamp: een geribbelde koker heeft geen gladde rand voor de schroefdraad — de tweede kap is weggelaten.');
    closed = null;
  }
  let layers = layersOf(p, kapSpec?.color ?? '#f2efe8');
  if (fluted && isShaded(layers.specs[0])) {
    notes.push('Geribbelde koker: de ribben zijn het patroon van laag 1 — het laagpatroon is weggelaten.');
    layers = { ...layers, specs: [{ ...layers.specs[0], pat: 'segment' }, ...layers.specs.slice(1)] };
  }
  if (closed && (layers.count > 1 || isShaded(layers.specs[0]))) {
    notes.push('Dichte lamp: een kap in lagen of met een laagpatroon past niet bij een tweede kap — de kap krijgt de textuur van het segment.');
    layers = { ...layers, count: 1, specs: [{ ...layers.specs[0], pat: 'segment' }] };
  }
  const shellVase = str(p, 'shellPrint') !== 'walls';
  // thick-and-thin layer patterns need several wall lines: no single wall there
  let kapMode: KapMode = KAP_PRINT.some((o) => o.value === p.kapPrint) ? (str(p, 'kapPrint') as KapMode) : 'spiraal';
  const kapLayers = kapSpec ? layers.specs.slice(0, Math.max(1, layers.count)) : [];
  if (kapSpec && kapMode !== 'gewoon' && kapLayers.some((q) => THICK_PATS.has(q.pat))) {
    notes.push(`Kap: strepen, raster, stippen en honingraat zijn dikke en dunne wand en kunnen niet als één wandlijn — de kap print met een gewone wand.`);
    kapMode = 'gewoon';
  }
  const shadeAsked = clamp(num(p, 'shadeWall'), 0.8, 3);
  const wallAsked = clamp(Number.isFinite(num(p, 'shellWall')) ? num(p, 'shellWall') : 0.8, 0.6, 3);
  const extra = tube ? clamp(Number.isFinite(num(p, 'tubeExtra')) ? num(p, 'tubeExtra') : 0, 0, 600) : 0;
  const c: Ctx = {
    pendant: isPendant, socket, texDepth: num(p, 'texDepth'), shadeWall: kapSpec && kapMode !== 'gewoon' ? Math.min(shadeAsked, VASE.line) : shadeAsked, baseShape: str(p, 'baseShape'),
    layers, layered: !!kapSpec && layers.count > 1,
    bore: tube ? tube.slide : BORE_R,
    core: tube ? tube.slide + 2.4 : CORE_R,
    tube,
    click,
    closed,
    shellWall: shellVase ? Math.min(wallAsked, 1) : wallAsked,
    shellVase,
    kapMode,
    slope: slopeOf(Number.isFinite(num(p, 'maxOverhang')) ? clamp(num(p, 'maxOverhang'), 45, 60) : 45),
  };
  const deg = Math.round((Math.atan(c.slope) * 180) / Math.PI);

  // world order bottom → top (segment 1 is the top one)
  const order = [...specs].reverse();
  const kaps = order.filter((s) => s.shape === 'kap');
  if (kaps.length > 1) throw new UserError('Er kan maar één kap in de lamp: de lamp zit in de kap, bij de fitting.');
  const kapIdx = order.findIndex((s) => s.shape === 'kap');
  // the chain of lamellas hangs (pendant) or stands (table) beyond the kap rim
  let chain: SegSpec[] = [];
  let tubeSpecs: SegSpec[] = order;
  if (kapIdx >= 0) {
    if (isPendant) {
      chain = order.slice(0, kapIdx);
      tubeSpecs = order.slice(kapIdx);
    } else {
      chain = order.slice(kapIdx + 1);
      tubeSpecs = order.slice(0, kapIdx + 1);
    }
    const end = isPendant ? 0 : tubeSpecs.length - 1;
    if (tubeSpecs[end].shape !== 'kap') throw new UserError('De kap moet aan de lampkant zitten: onderaan bij een hanglamp, bovenaan bij een tafellamp.');
  }
  if (tubeSpecs.some((s) => s.shape === 'lamel')) {
    throw new UserError('Een lamel (open ring) hangt aan de rand van een kap: zet eerst een kap en daarna afwisselend stijlen en lamellen.');
  }
  if (closed && chain.length) throw new UserError('Een dichte lamp kan geen stijlen en lamellen aan de rand van de kap hebben: zet "Dichte lamp" uit of verwijder de lamellen.');
  if (fluted && chain.length) throw new UserError('Lamellen kunnen niet aan de rand van een geribbelde koker hangen: kies een andere kapvorm of verwijder de lamellen.');
  // chain from the kap outward: posts, lamel, posts, lamel …
  const outward = isPendant ? [...chain].reverse() : chain;
  outward.forEach((s, i) => {
    const want = i % 2 === 0 ? 'stijlen' : 'lamel';
    if (s.shape !== want) throw new UserError(`Na de kap komen afwisselend stijlen en lamellen (segment ${s.slot} moet ${want === 'stijlen' ? 'een afstandshouder met stijlen' : 'een lamel'} zijn).`);
  });
  if (outward.length % 2 === 1) throw new UserError('Stijlen aan de rand van de kap hebben een lamel nodig om te dragen.');
  if (tubeSpecs.every((s) => s.shape === 'stijlen')) throw new UserError('Een lamp heeft minstens één echt segment nodig (geen alleen afstandshouders).');

  // pieces along the tube, world bottom → top
  const pieces: Piece[] = [];
  const hasKap = kapIdx >= 0;
  const useCover = !tube && bool(p, 'cover') && !hasKap;
  const coverH = socket.h - COVER.open + COVER.floor;
  if (!isPendant) {
    const D = clamp(num(p, 'baseD'), 60, 400);
    const H = clamp(num(p, 'baseH'), BASE.top + BASE.rimH + 6, 200);
    const base = newPiece('base', 'Voet', str(p, 'baseColor'), H, { slot: 0, shape: 'base', kap: '', D, H, v: 0, n: 0, flip: false, tex: 'glad', texN: 0, color: str(p, 'baseColor') });
    base.flipped = true;
    base.hub = [0, BASE.top];
    pieces.push(base);
  }
  if (useCover && isPendant) pieces.push(newPiece('cover', 'Fittingkraag', specs[count - 1].color, coverH));
  for (const s of tubeSpecs) {
    const role: Role = s.shape === 'kap' ? 'kap' : s.shape === 'stijlen' ? 'posts' : 'seg';
    pieces.push(newPiece(role, `${s.slot}. ${shortName(s)}`, s.color, Math.max(s.H, role === 'posts' ? 2 : 4), s));
  }
  if (useCover && !isPendant) pieces.push(newPiece('cover', 'Fittingkraag', specs[0].color, coverH));
  // the chain continues the list outward (pendant: downward, so prepend)
  // lamellas take post holes from both faces: at least the hole depth plus its tip
  const chainPieces = outward.map((s) => newPiece(s.shape === 'lamel' ? 'lamel' : 'posts', `${s.slot}. ${shortName(s)}`, s.color, Math.max(s.H, s.shape === 'lamel' ? POST_HOLE + 4 : 2), s));
  for (const cp of chainPieces) cp.chain = true;
  const all: Piece[] = isPendant ? [...[...chainPieces].reverse(), ...pieces] : [...pieces, ...chainPieces];
  if (tube) for (const pc of all) pc.minInner = c.bore;

  // tube posts at an open end of the stack have nothing to stand on: make them a neck
  const toNeck = (pc: Piece, why: string) => {
    const D = Math.ceil(Math.max(26, 2 * c.core));
    pc.role = 'seg';
    pc.spec = { ...pc.spec!, shape: 'hals', D, v: 0.2, tex: 'glad' };
    pc.name = `${pc.spec.slot}. Hals`;
    notes.push(`Segment ${pc.spec.slot}: ${why} — er is een hals (Ø${D}) van gemaakt.`);
  };
  all.forEach((pc, i) => {
    if (pc.role !== 'posts' || pc.chain) return;
    const lo = all[i - 1];
    const up = all[i + 1];
    if (!lo || !up || lo.role === 'posts' || up.role === 'posts' || lo.role === 'cover' || up.role === 'cover') toNeck(pc, 'stijlen hebben aan beide kanten een segment nodig');
  });

  // patterns and print orientation
  for (const pc of all) {
    if (pc.role === 'seg' || pc.role === 'kap' || pc.role === 'lamel') {
      const s = pc.spec!;
      pc.pattern = SPACERS.has(s.shape) && s.shape !== 'hals' ? ROUND : patternFor(s, c.texDepth);
      // fluted ring: tell when fewer ribs fit than asked
      if (s.shape === 'ribring') fluteOf(s.D / 2, s.v, s.n, s.groove ?? 0.45, s.round ?? 0.8, notes, pc.name);
    }
    if (pc.role === 'cap') pc.minInner = CAP.holeR;
  }
  // printed tube: rotational decorative shapes become thin open shells
  if (tube) {
    let solidFlat = false;
    for (const pc of all) {
      if (pc.role !== 'seg' || !pc.spec || pc.chain) continue;
      if (pc.spec.shape === 'ribring') {
        // a tall fluted ring becomes hollow: one fluted wall, round rims for the discs
        const sp = pc.spec;
        const f = fluteOf(sp.D / 2, sp.v, sp.n, sp.groove ?? 0.45, sp.round ?? 0.8);
        if (pc.h >= SHELL_MIN_H && flutedShellFits(f, pc.h, c.shellWall, Math.max(tube.shellIn, tube.hubR + 0.6))) {
          pc.role = 'shell';
          pc.flute = f;
          pc.pattern = ROUND;
        } else solidFlat = true;
        continue;
      }
      if (!SHELL_SHAPES.has(pc.spec.shape)) {
        solidFlat = true;
        continue;
      }
      if (pc.h < SHELL_MIN_H) {
        notes.push(`${pc.name}: lager dan ${SHELL_MIN_H} mm is te laag voor een hol deel met schijfmoeren — massief gemaakt.`);
        continue;
      }
      pc.role = 'shell';
      pc.pattern = ROUND;
    }
    if (solidFlat) tips.push('Bloem-, tandwiel- en platte schijven, platte ribbelringen en de hals blijven massief (ze zijn dun) en schuiven met een gewoon gat over de schroefbuis.');
  }
  const kapPiece = all.find((pc) => pc.role === 'kap');
  if (kapPiece) {
    // ceiling on the bed (pendant) or floor on the bed (table): the shade opens upward while printing
    kapPiece.flipped = isPendant;
    const l1 = layers.specs[0];
    if (c.layered || isShaded(l1)) {
      kapPiece.layer = l1;
      if (isShaded(l1)) kapPiece.pattern = ROUND;
      if (c.layered) {
        kapPiece.spigotIn = !tube;
        kapPiece.name = `${kapPiece.spec!.slot}. Kap laag 1 (buiten)`;
      }
    }
  }
  // spiral vase: a thin flat ceiling that prints as the bottom layers (posts or hidden vents make it thicker below)
  if (kapPiece && kapMode === 'spiraal' && !closed) kapPiece.ceil = VASE.ceil;
  for (const pc of all) if (pc.role === 'cover') pc.flipped = isPendant;
  if (kapPiece && fluted) {
    // ribbed glass sleeve: straight fluted wall, wide enough for the socket (and the inner layers)
    const spec = kapPiece.spec!;
    const R = Math.max(spec.D / 2, kapTopR(kapPiece, c));
    kapPiece.flute = fluteOf(R, spec.v, spec.n, spec.groove ?? 0.45, spec.round ?? 0.8, notes, kapPiece.name, (spec.scallop ?? 0) > 0.2);
    kapPiece.pattern = ROUND;
  }

  // printed tube: threaded discs close the shells
  if (tube) insertDiscs(all, c, extra, notes);
  const shells = all.filter((pc) => pc.role === 'shell');
  if (shells.length && shellVase && wallAsked > 1) notes.push('Vase mode: één wandlijn is hoogstens ~1 mm breed — de holle delen hebben een wand van 1 mm.');

  // posts: radius, thickness and the faces they occupy
  all.forEach((pc, i) => {
    if (pc.role !== 'posts') return;
    const s = pc.spec!;
    pc.postR = postRadius(s);
    pc.postCount = clamp(s.n, 3, 8);
    pc.postCircle = s.D / 2;
    const lo = all[i - 1];
    const up = all[i + 1];
    lo.faces[1] = 'posts';
    up.faces[0] = 'posts';
    if (lo.role === 'kap' && !pc.chain) lo.ceil = POST_HOLE + 1.5 + pc.postR;
    if (up.role === 'kap' && !pc.chain) up.ceil = POST_HOLE + 1.5 + pc.postR;
  });
  // hidden vents: a thicker ceiling holds the channels (trench over the cup, groove under the neighbour)
  if (closed?.vent === 'verborgen' && kapPiece) kapPiece.ceil = Math.max(kapPiece.ceil, HIDDEN.ceil);
  for (const pc of all) {
    if (pc.role === 'kap') pc.hub = isPendant ? [0, pc.ceil] : [pc.ceil, 0];
    if (pc.role === 'cover') pc.hub = isPendant ? [0, COVER.floor] : [COVER.floor, 0];
    if (pc.role === 'disc') pc.hub = [pc.h, pc.h];
  }
  // closed lamp: the seam (the widest point, at the rim) at the middle of the bulb
  const glass = bulbGlass(bulb, socket);
  const bulbMid = Math.max(0, glass.length - bulb.d / 2);
  if (closed && kapPiece && closed.center) {
    const drop = click ? click.H - click.mouth : socket.h;
    const H = kapPiece.ceil + drop + bulbMid;
    if (Math.abs(H - kapPiece.h) > 0.5) notes.push(`${kapPiece.name}: ${H.toFixed(0)} mm hoog (i.p.v. ${kapPiece.h.toFixed(0)}) zodat de naad ter hoogte van het midden van de lamp ligt.`);
    kapPiece.h = H;
    kapPiece.spec = { ...kapPiece.spec!, H };
  }
  for (const pc of all) {
    if (pc.role !== 'seg' || !pc.spec) continue;
    // the same shape either way up: keep it as designed
    const up = orientationCost(pc, c, false);
    const down = orientationCost(pc, c, true);
    pc.flipped = down < up * 0.8 - 1;
  }

  // centring cones between solid neighbours along the bought tube (the printed tube centres every part itself)
  const recessFits = (pc: Piece, face: 0 | 1) => {
    if (pc.role === 'lamel' || pc.role === 'posts' || pc.faces[face] !== 'flat') return false;
    const other = pc.faces[1 - face] === 'recess' ? RECESS.depth : pc.faces[1 - face] === 'posts' ? POST_HOLE + 2 : 0;
    const hub = pc.role === 'seg' ? pc.h - other : pc.hub[face];
    return hub >= RECESS_HUB;
  };
  for (let i = 0; i < all.length - 1 && !tube; i++) {
    const lo = all[i];
    const up = all[i + 1];
    if (lo.faces[1] !== 'flat' || up.faces[0] !== 'flat' || lo.chain || up.chain) continue;
    if (lo.role === 'kap' || up.role === 'kap') continue;
    if (!lo.flipped && recessFits(up, 0)) {
      lo.faces[1] = 'spigot';
      up.faces[0] = 'recess';
    } else if (up.flipped && recessFits(lo, 1)) {
      up.faces[0] = 'spigot';
      lo.faces[1] = 'recess';
    }
  }

  // printer fit of the raw sizes first: a clear message before heavy work
  const U = usable(printer);
  const checkFit = (name: string, d: number, h: number) => {
    if (!fitsOn(printer, [d, d, h])) {
      throw new UserError(`${name} (Ø${d.toFixed(0)} × ${h.toFixed(0)} mm) past niet op de ${printer.name} (max ${U.x} × ${U.y} × ${U.z} mm). Maak dit onderdeel kleiner.`);
    }
  };
  for (const pc of all) if (pc.spec && pc.role !== 'posts') checkFit(pc.name, pc.spec.D, pc.h);
  for (const pc of all) if (pc.role === 'disc') checkFit(pc.name, 2 * pc.discR!, pc.h + (pc.hubLen ?? 0));
  for (const pc of all)
    if (pc.role === 'kap' && pc.h < pc.ceil + 15) throw new UserError(`${pc.name}: een kap moet minstens ${Math.ceil(pc.ceil + 15)} mm hoog zijn.`);
  if (kapPiece?.flute && 2 * kapPiece.flute.R > kapPiece.spec!.D + 0.5) {
    notes.push(`${kapPiece.name}: breder gemaakt (Ø${(2 * kapPiece.flute.R).toFixed(0)} mm) zodat ${c.layered ? 'de lagen, de tussenruimtes en ' : ''}de ${click ? 'dop met de fitting' : 'fitting'} tussen de ribben passen.`);
  } else if (kapPiece?.layer && 2 * kapTopR(kapPiece, c) > kapPiece.spec!.D + 0.5) {
    notes.push(`${kapPiece.name}: breder gemaakt (Ø${(2 * kapTopR(kapPiece, c)).toFixed(0)} mm) zodat ${c.layered ? 'alle lagen, de tussenruimtes en ' : ''}de fitting erin passen.`);
  } else if (kapPiece && click && 2 * kapTopR(kapPiece, c) > kapPiece.spec!.D + 0.5) {
    notes.push(`${kapPiece.name}: breder gemaakt (Ø${(2 * kapTopR(kapPiece, c)).toFixed(0)} mm) zodat de dop met de fitting erin past.`);
  }
  if (kapPiece && c.layered) {
    const need = kapPiece.ceil + (layers.count - 1) * LAYER_CEIL + 15;
    if (kapPiece.h < need) throw new UserError(`${kapPiece.name}: een kap met ${layers.count} lagen moet minstens ${Math.ceil(need)} mm hoog zijn.`);
  }

  // a kap that closes in again under the bulb, steeper than 45°: in two parts or with support
  if (kapPiece && !fluted && closingKap(kapPiece.spec!.kap)) {
    const spec = kapPiece.spec!;
    const info = closingOf(kapRadius(spec, kapTopR(kapPiece, c)), kapPiece.h - kapPiece.ceil, kapPiece.h, 0.5, c.slope);
    if (info.steep) {
      if (c.layered) throw new UserError(`${kapPiece.name}: een kap in lagen kan niet weer dichtlopen (de lagen passen er niet in). Neem één laag of een kap die naar de rand toe wijder wordt.`);
      if (closed) throw new UserError(`${kapPiece.name}: een kap die weer dichtloopt heeft al een opening onder de lamp: zet "Dichte lamp" uit.`);
      kapPiece.closing = { mode: (spec.split as ClosingMode | undefined) ?? 'druppel', zw: info.zw };
    }
  }

  const finishAny = (pc: Piece) => (pc.role === 'shell' || pc.role === 'disc' ? finishPrinted(pc, c) : finish(pc, c));
  for (const pc of all) if (pc.role !== 'posts') finishAny(pc);
  // closed lamp: the threaded neck goes on the rim as printed (widest point)
  let seam: Seam | null = null;
  if (closed && kapPiece) {
    seam = seamOf(kapPiece.final[kapPiece.final.length - 1].o, closed.c);
    if (seam.neckIn < 20) throw new UserError(`${kapPiece.name}: de rand is te smal voor de schroefdraad van een dichte lamp. Maak de kap breder of kies een andere kapvorm.`);
    kapPiece.seam = seam;
    finish(kapPiece, c);
  }

  // posts along the tube: a radius both neighbours can hold
  let changed = false;
  all.forEach((pc, i) => {
    if (pc.role !== 'posts' || pc.chain) return;
    const lo = all[i - 1];
    const up = all[i + 1];
    const r = pc.postR! + 0.15;
    const a = postWindow(lo, 1, r, c.bore);
    const b = postWindow(up, 0, r, c.bore);
    const minR = Math.max(a[0], b[0]);
    const maxR = Math.min(a[1], b[1]);
    if (minR > maxR) {
      lo.faces[1] = 'flat';
      up.faces[0] = 'flat';
      toNeck(pc, 'de stijlen passen niet in de buursegmenten');
      changed = true;
      return;
    }
    const want = clamp(pc.postCircle!, minR, maxR);
    if (Math.abs(want - pc.postCircle!) > 0.5) notes.push(`Segment ${pc.spec!.slot}: stijlen op Ø${(2 * want).toFixed(0)} mm gezet zodat ze in de buursegmenten passen.`);
    pc.postCircle = want;
  });
  if (changed) {
    // posts turned into a neck: plain and upright, then rebuild everything with the flat faces
    for (const pc of all) {
      if (pc.role === 'seg' && pc.spec?.shape === 'hals' && !pc.final.length) {
        pc.pattern = ROUND;
        pc.flipped = false;
      }
    }
    for (const pc of all) if (pc.role !== 'posts') finishAny(pc);
  }

  // posts in the lamella chain: the kap rim and the lamellas reach in to the post circle
  all.forEach((pc, i) => {
    if (pc.role !== 'posts' || !pc.chain) return;
    const lo = all[i - 1];
    const up = all[i + 1];
    const r = pc.postR! + 0.1;
    const outer = (q: Piece, face: 0 | 1) => {
      const s = stackFinal(q);
      const d = POST_HOLE + r + 1;
      let m = Infinity;
      for (let z = face === 0 ? 0 : q.h - d; z <= (face === 0 ? d : q.h) + 1e-9; z += 0.25) m = Math.min(m, sampleAt(s, z, 'o') * q.pattern.min);
      return m;
    };
    const maxR = Math.min(outer(lo, 1), outer(up, 0)) - r - 1.2;
    const want = Math.min(pc.postCircle!, maxR);
    if (want < r + 2) throw new UserError(`Segment ${pc.spec!.slot}: de stijlen passen niet op de rand — maak de kap of lamel groter of de stijlen dunner.`);
    if (want < pc.postCircle! - 0.5) notes.push(`Segment ${pc.spec!.slot}: stijlen op Ø${(2 * want).toFixed(0)} mm gezet zodat ze op de rand passen.`);
    pc.postCircle = want;
    for (const q of [lo, up]) q.anchorR = Math.min(q.anchorR, want - r - 1.2);
  });
  for (const pc of all) if ((pc.role === 'kap' || pc.role === 'lamel') && Number.isFinite(pc.anchorR)) finish(pc, c);

  // world positions (table lamp with extra tube length: the stack stands on a threaded stem above the base)
  let z = !isPendant ? BASE.lidT : 0;
  for (const pc of all) {
    pc.z0 = z;
    z += pc.h;
    if (pc.role === 'base' && extra > 0) z += extra;
  }
  const stackTop = z;

  // nested layers inside the kap (each on the tube, under the ceiling of the one around it)
  const layerPieces = kapPiece?.layer ? buildLayers(kapPiece, c, chainPieces.length > 0, notes) : [];

  // socket and bulb
  const tubePieces = all.filter((pc) => !pc.chain);
  const end = isPendant ? tubePieces[0] : tubePieces[tubePieces.length - 1];
  // the socket sits under the innermost layer
  const sock = end.role === 'kap' && layerPieces.length ? layerPieces[layerPieces.length - 1] : end;
  let socketFace: number;
  if (end.role === 'kap') socketFace = isPendant ? sock.z0 + sock.h - sock.ceil : sock.z0 + sock.ceil;
  else if (end.role === 'cover') socketFace = isPendant ? end.z0 + end.h - COVER.floor : end.z0 + COVER.floor;
  else socketFace = isPendant ? end.z0 : end.z0 + end.h;
  const dir: 1 | -1 = isPendant ? -1 : 1;
  // printed tube: the cup's shoulder is at the socket face, the socket hangs in the cup
  const shoulder = socketFace;
  const cupRim = click ? shoulder + dir * click.H : shoulder;
  const sockTop = click ? cupRim - dir * click.top : socketFace;
  const mouth = click ? cupRim - dir * click.mouth : socketFace + dir * socket.h;
  const tip = mouth + dir * glass.length;
  const bulbCentre = mouth + dir * bulbMid;

  // the socket (and the cup) must fit inside the kap
  if (end.role === 'kap') {
    const s = stackFinal(sock);
    const span = Math.abs(mouth - shoulder);
    for (let t = 1; t <= span; t += 2) {
      const zw = shoulder + dir * t;
      const zl = zw - sock.z0;
      if (zl < 0 || zl > sock.h) continue;
      const need = click ? (t <= click.H ? click.Rc + 0.5 : click.bodyR + 0.4) : socket.d / 2 + 0.4;
      if (sampleAt(s, zl, 'i') < need) {
        throw new UserError(`De ${socket.label}-fitting${click ? ' met de dop' : ''} past niet in de ${layerPieces.length ? 'binnenste laag' : 'kap'}. Maak de kap breder${layerPieces.length ? ', de tussenruimte kleiner of neem minder lagen' : ''}.`);
      }
    }
  }

  // closed lamp: the second shade on the rim of the kap (below a pendant, on top of a table lamp)
  let kap2: Piece | null = null;
  if (closed && kapPiece && seam) {
    const spec = kapPiece.spec!;
    const name = `${spec.slot}. ${isPendant ? 'Onderkap' : 'Bovenkap'}`;
    const poleR = Math.max(16, Math.min(0.3 * seam.R, 40));
    let H2 = closed.shape === 'spiegel' ? kapPiece.h : closed.H;
    let raw: LatheSample[];
    let inward: Inward | undefined;
    if (closed.shape === 'binnen') {
      // the wall runs on from the seam (straight, or as the kap's mirror image), then curves in to the opening
      const mirror = partnerRadius(spec, { ...closed, shape: 'spiegel' }, seam.R, kapPiece.h, poleR);
      inward = inwardSamples(closed.wall === 'kap' ? mirror : () => seam.R, seam, closed, c.shadeWall, kapPiece.pattern.min < 1, notes, name);
      H2 = inward.H;
      raw = inward.samples;
    } else {
      const radius = partnerRadius(spec, closed, seam.R, H2, poleR);
      const ring = ringFactor({ ...spec, H: H2 }, c.texDepth, seam.R);
      raw = partnerSamples((d) => radius(d) * ring(H2 - d), H2, seam, c.shadeWall, CLOSED_FLOOR);
      // plain at the seam (the band), the texture of the kap further down
      for (const q of raw) q.tex = kapPiece.pattern.min < 1 ? smoothstep(seam.depth + 2, seam.depth + 7, H2 - q.z) : 0;
    }
    const seamZ = isPendant ? kapPiece.z0 : kapPiece.z0 + kapPiece.h;
    kap2 = newPiece('kap2', name, kapPiece.color, H2, spec);
    kap2.seam = seam;
    kap2.inward = inward;
    kap2.pattern = kapPiece.pattern;
    kap2.flipped = !isPendant;
    kap2.z0 = isPendant ? seamZ - H2 : seamZ;
    kap2.final = printable(raw, kap2.pattern, 1, c.slope);
    kap2.zmin = 0;
    kap2.zmax = H2;
    if (seam.depth + 15 > H2) throw new UserError(`${kap2.name}: minstens ${Math.ceil(seam.depth + 15)} mm hoog voor de schroefdraad in de naad.`);
  }

  // clearance
  const clearance = num(p, 'clearance');
  let nearest = Infinity;
  let nearestName = '';
  const outlines = [...all, ...layerPieces, ...(kap2 ? [kap2] : [])].filter((pc) => pc.role !== 'posts' && pc.role !== 'cover').map(outlineOf);
  if (kapPiece?.seam) {
    // the threaded neck reaches past the rim into the second shade
    const s = kapPiece.seam;
    const zr = isPendant ? kapPiece.z0 : kapPiece.z0 + kapPiece.h;
    outlines.push(ringOutline(kapPiece.name, isPendant ? zr - s.len : zr, isPendant ? zr : zr + s.len, s.neckIn, s.Rm));
  }
  for (const o of outlines) {
    const pc = { name: o.name };
    const d = clearanceTo(o, glass, mouth, dir);
    if (d < 0) {
      if (kap2?.inward && o.name === kap2.name) throw new UserError(`De lamp (${bulb.label.split(' —')[0]}) raakt de bocht van ${kap2.name}. Maak het rechte stuk langer, de opening groter of kies een kleinere lamp.`);
      throw new UserError(`De lamp (${bulb.label.split(' —')[0]}) raakt ${pc.name}. Kies een kleinere lamp of maak de kap${kap2 ? ' of de tweede kap' : '/lamel'} ruimer.`);
    }
    if (d < nearest) {
      nearest = d;
      nearestName = pc.name;
    }
  }
  if (nearest < clearance) {
    warnings.push(`Maar ${nearest.toFixed(0)} mm tussen de lamp en ${nearestName} (gewenst ${clearance} mm). Gebruik een kleinere lamp of maak de kap ruimer — en alleen LED.`);
  }

  // kap opening: can the bulb be changed?
  if (end.role === 'kap' && !kap2) {
    const s = stackFinal(end);
    const rimZ = isPendant ? 0 : end.h;
    const layerRims = layerPieces.map((q) => sampleAt(stackFinal(q), isPendant ? 0 : q.h, 'i'));
    const rimR = Math.min(sampleAt(s, rimZ, 'i'), ...layerRims, ...all.filter((q) => q.role === 'lamel').map((q) => q.final[0].i));
    if (rimR * 2 < bulb.d + 4) {
      const half = end.closing?.zs !== undefined ? `klik je het ${isPendant ? 'onder' : 'boven'}deel van de kap los` : 'moet je de kap losnemen';
      warnings.push(`De opening (Ø${(rimR * 2).toFixed(0)} mm) is kleiner dan de lamp (Ø${bulb.d} mm): om de lamp te wisselen ${half}.`);
    }
  }

  // printed tube: thread references (piece 1 of the tube; the helix continues across the joints)
  const ref = { z: cupRim, rot: 0, flip: !isPendant };
  const meshed = (zOrigin: number, flip: boolean) => (tube ? meshTurn(tube.thread, ref, { z: zOrigin, flip }) : 0);

  // ---- solids
  const parts: PartOut[] = [];
  const scene: SceneItem[] = [];
  const masses: { m: number; z: number }[] = [];
  const grams = (m: Manifold) => {
    const v = m.volume();
    const shell = Math.min(v, m.surfaceArea() * 0.84);
    return ((shell + (v - shell) * 0.15) * 1.24) / 1000;
  };
  const rows: (string | number)[][] = [];
  let savedG = 0;
  // closed lamp ventilation: open area (mm²) at the kap and at the second shade, the channels in the ceiling
  let kapVentArea = 0;
  let kap2VentArea = 0;
  let ceilVents: CeilingVents | null = null;
  let ceilVentsUnder: string | null = null;
  let seamArea = 0;

  // post holes in the neighbours of every posts spacer
  let parity = 0;
  all.forEach((pc, i) => {
    if (pc.role !== 'posts') return;
    const n = pc.postCount!;
    pc.postPhase = (parity++ % 2) * (Math.PI / n) + Math.PI / 2;
    const r = pc.postR! + (pc.chain ? 0.1 : 0.15);
    for (let k = 0; k < n; k++) {
      const a = pc.postPhase + (k * TAU) / n;
      const x = pc.postCircle! * Math.cos(a);
      const y = pc.postCircle! * Math.sin(a);
      all[i - 1].holes.push({ face: 1, x, y, r });
      all[i + 1].holes.push({ face: 0, x, y, r });
    }
  });
  // holes from both faces of a thin part must not meet
  for (const pc of all) {
    const top = pc.holes.filter((q) => q.face === 1);
    const bottom = pc.holes.filter((q) => q.face === 0);
    if (!top.length || !bottom.length || pc.h >= 2 * (POST_HOLE + 6) + 1) continue;
    for (const a of top)
      for (const b of bottom)
        if (Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r + 1.5) throw new UserError(`${pc.name}: de gaten voor de stijlen boven en onder raken elkaar. Maak het segment dikker of kies een ander aantal stijlen.`);
  }
  // post holes in print coordinates (also for discs: same placement rules)
  const holeCuts = (pc: Piece) =>
    pc.holes.map((hole) => {
      const cutter = postHoleCutter(M, hole.r);
      const faceZ = hole.face === 0 ? 0 : pc.h;
      const zp = pc.flipped ? pc.zmax - faceZ : faceZ - pc.zmin;
      const inward = (hole.face === 0 ? 1 : -1) * (pc.flipped ? -1 : 1);
      // a part turned for its thread: the holes turn back so they stay over the posts
      const a = -(pc.rot ?? 0);
      const hx = hole.x * Math.cos(a) - hole.y * Math.sin(a);
      const hy = hole.x * Math.sin(a) + hole.y * Math.cos(a);
      const y = pc.flipped ? -hy : hy;
      return inward > 0 ? cutter.translate([hx, y, zp]) : cutter.mirror([0, 0, 1]).translate([hx, y, zp]);
    });

  // how the kap and its layers print (spiral vase, one wall, plain)
  const plans: { name: string; plan: WallPlan }[] = [];
  const planOut = (w: WallPlan): Partial<PartOut> => ({ ...(w.slicer ? { slicer: w.slicer } : {}), ...(w.estimate ? { estimate: w.estimate } : {}) });
  const addLayerPart = (pc: Piece) => {
    const printH = pc.final[pc.final.length - 1].z;
    const maxO = Math.max(...pc.final.map((q) => q.o));
    checkFit(pc.name, 2 * maxO, printH);
    const solid = shellSolid(M, pc);
    const plan = wallPlan(pc, solid, c);
    plans.push({ name: pc.name, plan });
    const idx = parts.length;
    parts.push({ name: pc.name, solid, color: pc.color, ...materialOf(pc), select: selectOf(pc), ...planOut(plan) });
    scene.push({ kind: 'part', part: idx, matrix: placeMatrix(pc) });
    pc.partIndex = idx;
    masses.push({ m: grams(solid), z: pc.z0 + pc.h / 2 });
    rows.push([kapPiece!.spec!.slot, `${pc.name.replace(/^\d+\. /, '')} · ${patternLabel(pc.layer!)}`, `Ø${(2 * maxO).toFixed(0)} × ${pc.h.toFixed(0)} mm`, colorName(pc.color), `${pc.flipped ? 'ondersteboven' : 'rechtop'}${planLabel(plan)}`]);
  };
  for (const pc of all) {
    if (pc.role === 'posts') {
      const n = pc.postCount!;
      const L = pc.h + 2 * POST_HOLE;
      const idx = parts.length;
      parts.push({ name: `${pc.name} (Ø${(2 * pc.postR!).toFixed(0)} × ${L.toFixed(0)} mm)`, solid: pinSolid(M, pc.postR!, L), quantity: n, color: pc.color, ...materialOf(pc), select: selectOf(pc) });
      for (let k = 0; k < n; k++) {
        const a = pc.postPhase! + (k * TAU) / n;
        scene.push({ kind: 'part', part: idx, matrix: translation(pc.postCircle! * Math.cos(a), pc.postCircle! * Math.sin(a), pc.z0 - POST_HOLE) });
      }
      masses.push({ m: grams(parts[idx].solid) * n, z: pc.z0 + pc.h / 2 });
      rows.push([pc.spec!.slot, `${n}× stijl`, `Ø${(2 * pc.postR!).toFixed(0)} × ${L.toFixed(0)} mm op Ø${(2 * pc.postCircle!).toFixed(0)}`, colorName(pc.color), 'rechtop']);
      continue;
    }
    if (pc.role === 'disc') {
      pc.rot = meshed(printOrigin(pc), pc.flipped);
      const grooves = (pc.grooves ?? []).map((g) => ({ ...g }));
      let solid = discSolid(M, tube!, { R: pc.discR!, t: pc.h, hub: pc.hubLen ?? 0, grooves });
      if (pc.holes.length) solid = solid.subtract(M.Manifold.union(holeCuts(pc)));
      const idx = parts.length;
      parts.push({ name: pc.name, solid, color: pc.color, ...(pc.material ? { material: pc.material } : {}), select: selectOf(pc) });
      scene.push({ kind: 'part', part: idx, matrix: placeRot(pc) });
      pc.partIndex = idx;
      masses.push({ m: grams(solid), z: pc.z0 + pc.h / 2 });
      rows.push(['–', `${pc.name} (moer)`, `Ø${(2 * pc.discR!).toFixed(0)} × ${(pc.h + (pc.hubLen ?? 0)).toFixed(1)} mm`, colorName(pc.color), 'plat, naaf boven']);
      continue;
    }
    if (pc.role === 'shell') {
      const sh = pc.shell!;
      const hubs = pc.hubs ?? [];
      const need = (zs: number) => {
        let r = tube!.shellIn;
        for (const h of hubs) if ((h.face === 0 ? zs : sh.H - zs) <= h.len + 0.5) r = Math.max(r, h.r);
        return r;
      };
      const maxO = Math.max(...sh.o);
      checkFit(pc.name, 2 * maxO, sh.H);
      if (sh.shrunk < 0.97) notes.push(`${pc.name}: zonder support kan de wand niet vlakker dan ${deg}° lopen (in beide richtingen, voor een holle schaal), dus is hij Ø${(2 * maxO).toFixed(0)} mm geworden (i.p.v. Ø${pc.spec!.D.toFixed(0)}). Maak hem hoger voor de volle maat.`);
      const solid = pc.flute ? flutedShellSolid(M, pc.flute, c.shellWall, sh.H) : gridSolid(M, shellGrid(sh, pc.flipped, need));
      const idx = parts.length;
      // vase mode: open at both ends, a plate of its own in spiral vase with 0 bottom layers
      parts.push({ name: `${pc.name} (hol)`, solid, color: pc.color, ...materialOf(pc), select: selectOf(pc), ...(c.shellVase ? { estimate: 'thin' as const, slicer: { spiral: { bottom: 0, line: c.shellWall } } } : {}) });
      scene.push({ kind: 'part', part: idx, matrix: placeMatrix(pc) });
      pc.partIndex = idx;
      const g = grams(solid);
      masses.push({ m: g, z: pc.z0 + pc.h / 2 });
      // the same shape solid (2 walls plus 15% infill) against the shell
      const ends = Math.PI * (sh.rims[0].ro ** 2 + sh.rims[1].ro ** 2 - 2 * c.bore ** 2);
      savedG += Math.max(0, solidGrams(solidVolume(sh, c.bore), solid.surfaceArea() / 2 + ends + TAU * c.bore * sh.H) - g);
      rows.push([pc.spec!.slot, `${shapeLabel(pc.spec!)} · hol`, `Ø${(2 * maxO).toFixed(0)} × ${sh.H.toFixed(0)} mm, wand ${c.shellWall.toFixed(1)}`, colorName(pc.color), `${pc.flipped ? 'ondersteboven' : 'rechtop'} · ${c.shellVase ? 'vase mode' : '2 wanden'}`]);
      continue;
    }
    const printH = pc.final[pc.final.length - 1].z + (pc.seam ? pc.seam.len : 0);
    const maxO = Math.max(...pc.final.map((q) => q.o));
    checkFit(pc.name, 2 * maxO, printH);
    if ((pc.shrunk ?? 1) < 0.97 && pc.spec && pc.role !== 'base') {
      notes.push(`${pc.name}: zonder support kan de wand niet vlakker dan 45° oplopen, dus is hij Ø${(2 * maxO).toFixed(0)} mm geworden (i.p.v. Ø${pc.spec.D.toFixed(0)}). Maak hem hoger voor de volle maat.`);
    }
    if (pc.role === 'base' && tube) pc.rot = meshed(printOrigin(pc), true);
    let solid = shellSolid(M, pc);
    const add: Manifold[] = [];
    const cut: Manifold[] = [...holeCuts(pc)];
    if (pc.grooves?.length) cut.push(...grooveCuts(M, pc, Math.round(clamp((TAU * maxO) / 1.5, 96, 512))));
    if (pc.role === 'base') {
      // cable slot at the bottom edge and three pilot holes for the lid screws (printed upside down)
      const s = stackFinal(pc);
      const R = s[0].o;
      const screwR = R - BASE.rimW / 2 - 0.4;
      cut.push(M.Manifold.cube([R + 10, BASE.slotW, BASE.slotH + 1]).translate([0, -BASE.slotW / 2, printH - BASE.slotH]));
      for (const a of LID_SCREWS) cut.push(M.Manifold.cylinder(11, 1.25, 1.25, 16).translate([screwR * Math.cos(a), -screwR * Math.sin(a), printH - 10]));
      // printed tube: the threaded hub in the top (the tube screws in from above)
      if (tube) add.push(hubSolid(M, tube, tube.hubR + 1.5));
    }
    if (pc.seam) {
      // closed lamp: threaded neck on the rim (top of the print)
      const zr = pc.final[pc.final.length - 1].z;
      add.push(neckSolid(M, pc.seam, zr, latheInnerSegs(pc.final)));
      if (closed?.vent === 'gaatjes' && pc.role === 'kap') {
        // vents near the ceiling/floor (bed side of the print): diamonds, 45° edges
        const a = VISIBLE.a;
        const zv = pc.ceil + 4 + a;
        if (zv + a < zr - 10) {
          const rin = Math.min(sampleAt(pc.final, zv - a, 'i'), sampleAt(pc.final, zv + a, 'i'));
          const rout = Math.max(sampleAt(pc.final, zv - a, 'o'), sampleAt(pc.final, zv + a, 'o'));
          cut.push(...ventCutters(M, VISIBLE.n, zv, rin - 1.5, rout + 1.5, a, Math.PI / VISIBLE.n));
          kapVentArea += VISIBLE.n * 2 * a * a;
        }
      }
      if (closed?.vent === 'verborgen' && pc.role === 'kap') {
        const i = all.indexOf(pc);
        const nb = isPendant ? all[i + 1] : all[i - 1];
        const fallback = tube ? topCapLayout(tube).minR : isPendant && bool(p, 'cableCap') ? CAP.r : 10;
        const cover = nb ? coverRadius(nb, isPendant ? 0 : 1) : isPendant ? fallback : 0;
        ceilVents = ceilingVentPlan(pc, c, cover);
        ceilVentsUnder = ceilVents.rExit !== null ? (nb ? `de rand van het deel ${isPendant ? 'erboven' : 'eronder'} (${nb.name})` : 'het topkapje') : null;
        if (ceilVents.angles.length) cut.push(...ceilingVentCutters(M, ceilVents));
      }
    }
    if (add.length) solid = M.Manifold.union([solid, ...add]);
    if (cut.length) solid = solid.subtract(M.Manifold.union(cut));
    if (pc.closing?.zs !== undefined) {
      // a kap that closes in again: two halves at the widest point, the rim half turned onto its rim
      const zs = pc.closing.zs;
      const joint = jointSolids(M, pc.final, zs, latheInnerSegs(pc.final));
      const sp = splitSolid(M.Manifold.union([solid, joint.bead]), zs, printH);
      const ceilingPart = M.Manifold.union([sp.lower, joint.collar]);
      const ceilingUp = isPendant;
      const names = [`${pc.name} ${ceilingUp ? 'bovendeel' : 'onderdeel'}`, `${pc.name} ${ceilingUp ? 'onderdeel' : 'bovendeel'} (klikt erop)`];
      const halves: [Manifold, M4, string][] = [
        [ceilingPart, placeMatrix(pc), 'plafond op het bed'],
        [sp.upper, mul(placeMatrix(pc), sp.matrix), 'rand op het bed'],
      ];
      // the click joint (collar, bead) needs normal walls: both halves print in one go with a single-wall range
      const zone = thinZone(pc, c);
      const zg = zs + 0.55 * JOINT.L + 2;
      const lowZone: [number, number] | null = zone && Math.min(zone[1], zs - JOINT.T - 1.5) - zone[0] > 5 ? [zone[0], Math.min(zone[1], zs - JOINT.T - 1.5)] : null;
      const upZone: [number, number] | null = zone && Math.min(zone[1], printH) - Math.max(zone[0], zg) > 5 ? [printH - Math.min(zone[1], printH), printH - Math.max(zone[0], zg)] : null;
      const halfPlans = [wallPlan(pc, ceilingPart, c, { zone: lowZone, spiral: false }), wallPlan(pc, sp.upper, c, { zone: upZone, spiral: false })];
      if (c.kapMode === 'spiraal') notes.push(`${pc.name}: de klikverbinding van "In 2 delen" kan niet in spiraalvaas — beide delen printen in één keer met een gewoon plafond en daarboven één wand (hoogtebereik in de 3MF). Kies "Druppelvorm" voor spiraalvaas.`);
      halves.forEach(([m, matrix, how], k) => {
        const idx = parts.length;
        const plan = halfPlans[k];
        plans.push({ name: names[k], plan });
        parts.push({ name: names[k], solid: m, color: pc.color, select: selectOf(pc), ...materialOf(pc), ...planOut(plan) });
        scene.push({ kind: 'part', part: idx, matrix });
        if (k === 0) pc.partIndex = idx;
        masses.push({ m: grams(m), z: pc.z0 + pc.h / 2 });
        const hk = k === 0 ? zs : printH - zs;
        rows.push([pc.spec!.slot, `${shapeLabel(pc.spec!)} · ${k === 0 ? (ceilingUp ? 'bovendeel' : 'onderdeel') : `${ceilingUp ? 'onderdeel' : 'bovendeel'}, klikt erop`}`, `Ø${(2 * maxO).toFixed(0)} × ${hk.toFixed(0)} mm`, colorName(pc.color), `${how}${planLabel(plan)}`]);
      });
      const rimOpen = 2 * sampleAt(pc.final, printH, 'i');
      tips.push(
        `${pc.name}: loopt onder de lamp weer dicht, steiler dan ${deg}°. Daarom is hij gedeeld op de breedste plek (Ø${(2 * maxO).toFixed(0)} mm, ${pc.closing.zw.toFixed(0)} mm boven de rand) in twee delen die elk zonder support printen: het deel met het plafond ligt met het plafond op het bed, het andere deel met de rand (Ø${rimOpen.toFixed(0)} mm) op het bed. Druk ze in elkaar: de kraag klikt achter een randje (speling ${String(JOINT.clr).replace('.', ',')} mm; zit hij te los, een paar druppels lijm).`,
      );
      if ((pc.closing.trimmed ?? 0) > 0.04) notes.push(`${pc.name}: ook in twee delen hangt de vorm hier en daar steiler dan ${deg}° over; daar loopt hij als rechte kegel (Ø${(2 * maxO).toFixed(0)} mm breed). Kies "In één stuk, met support" voor de precieze vorm.`);
      continue;
    }
    if (pc.closing?.mode === 'druppel') {
      tips.push(
        `${pc.name}: druppelvorm. Waar de kap steiler dan ${deg}° overhangt, loopt hij als rechte kegel die vloeiend in de bol overgaat, zodat hij in één stuk zonder support print (ook in vase mode: één wand, plafond op het bed).${(pc.closing.trimmed ?? 0) > 0.04 ? ` Hij is daardoor Ø${(2 * maxO).toFixed(0)} mm breed i.p.v. Ø${pc.spec!.D.toFixed(0)}: kies "In 2 delen" of "Met support" voor de volle bol, of zet Max. overhang hoger (vase mode haalt vaak 50–60°).` : ''}`,
      );
    }
    if (pc.closing?.mode === 'support' && pc.closing.zones?.length) {
      const zones = pc.closing.zones.map(([a, b]) => `${a.toFixed(0)}–${b.toFixed(0)} mm`).join(' en ');
      const rim = pc.closing.zones.map(([a, b]) => `${Math.max(0, printH - b).toFixed(0)}–${(printH - a).toFixed(0)} mm`).join(' en ');
      warnings.push(`${pc.name}: in één stuk met support. Zet in Bambu Studio support aan (tree, automatisch; niet alleen op het printbed): de wand hangt over op ${zones} boven het bed (${rim} vanaf de rand van de kap). Plafond op het bed.`);
    }
    // the kap: spiral vase, one wall above the ceiling or plain (support rules out spiral vase)
    const plan: WallPlan = pc.role === 'kap' ? wallPlan(pc, solid, c, { spiral: pc.closing?.mode !== 'support' }) : { mode: 'gewoon' };
    if (pc.role === 'kap') plans.push({ name: pc.name, plan });
    const idx = parts.length;
    parts.push({ name: pc.name, solid, color: pc.color, select: selectOf(pc), ...materialOf(pc), ...planOut(plan) });
    scene.push({ kind: 'part', part: idx, matrix: pc.rot !== undefined ? placeRot(pc) : placeMatrix(pc) });
    pc.partIndex = idx;
    masses.push({ m: grams(solid), z: pc.z0 + pc.h / 2 });
    const s = pc.spec;
    rows.push([
      s?.slot || '–',
      pc.role === 'seg' || pc.role === 'kap' || pc.role === 'lamel' ? shapeLabel(s!) + (pc.layer ? `${c.layered ? ' — laag 1' : ''}${isShaded(pc.layer) ? ` · ${patternLabel(pc.layer)}` : ''}` : '') + (pc.seam ? ' · met schroefdraad in de naad' : '') : pc.name,
      `Ø${(2 * maxO).toFixed(0)} × ${pc.h.toFixed(0)} mm`,
      colorName(pc.color),
      `${pc.flipped ? 'ondersteboven' : 'rechtop'}${planLabel(plan)}`,
    ]);
    if (pc.role === 'kap') layerPieces.forEach(addLayerPart);
  }

  // closed lamp: the second shade (female band at the rim, closed floor with vents)
  if (kap2 && seam) {
    const H2 = kap2.h;
    const s = kap2.final;
    checkFit(kap2.name, 2 * Math.max(...s.map((q) => q.o)), H2);
    const pat = kap2.pattern;
    let tol = 0.02;
    let rs = simplifySamples(s, tol);
    while (rs.length * pat.segs > 120000 && tol < 0.5) {
      tol *= 1.6;
      rs = simplifySamples(s, tol);
    }
    const outer: Ring[] = rs.map((q) => ({ z: q.z, r: (th: number) => q.o * (1 - q.tex * (1 - pat.fn(th))) }));
    const zBand = H2 - seam.depth;
    // inward shape: open at the bottom (the inner wall starts on the bed); else a closed floor
    const floor = kap2.inward ? 0 : CLOSED_FLOOR;
    const roundIn = s.filter((q) => q.z >= floor - 1e-6 && q.z < zBand - 1e-6);
    const innerRings: Ring[] = [
      ...ringsOf([floor, ...simplifySamples(roundIn, 0.03).map((q) => q.z).filter((zz) => zz > floor + 1e-3 && zz < zBand - 1e-3), zBand], (zz) => sampleAt(s, zz, 'i')),
      ...bandRings(seam, H2),
    ];
    let solid = wallSolid(M, { segs: pat.segs, rings: outer }, { segs: seam.segs, rings: innerRings });
    const vent = closed!.vent;
    if (vent === 'gaatjes' && !kap2.inward) {
      const holes = floorVents(M, 6, Math.min(0.55 * sampleAt(s, 0, 'o'), sampleAt(s, 0, 'o') - 6), 2.2, CLOSED_FLOOR);
      solid = solid.subtract(M.Manifold.union(holes));
      kap2VentArea += holes.length * Math.PI * 2.2 * 2.2;
    }
    if (vent === 'verborgen' && !kap2.inward) {
      const angles = Array.from({ length: HIDDEN.n }, (_, j) => ((j + 0.5) * TAU) / HIDDEN.n);
      solid = solid.subtract(M.Manifold.union(seamVentCutters(M, seam, H2, angles)));
      seamArea = seamVentArea(seam, angles.length);
    }
    kap2.rot = meshTurn(SEAM_THREAD, { z: printOrigin(kapPiece!), rot: 0, flip: kapPiece!.flipped, phase: kapPiece!.final[kapPiece!.final.length - 1].z }, { z: printOrigin(kap2), flip: kap2.flipped, phase: H2 });
    const idx = parts.length;
    parts.push({ name: kap2.name, solid, color: kap2.color, ...materialOf(kap2), select: selectOf(kap2) });
    scene.push({ kind: 'part', part: idx, matrix: placeRot(kap2) });
    kap2.partIndex = idx;
    masses.push({ m: grams(solid), z: kap2.z0 + H2 / 2 });
    rows.push([kap2.spec!.slot, `${kap2.name.replace(/^\d+\. /, '')} · schroeft op de kap`, `Ø${(2 * seam.R).toFixed(0)} × ${H2.toFixed(0)} mm`, colorName(kap2.color), 'rand boven']);
  }

  // lid of the base
  const base = all.find((pc) => pc.role === 'base');
  let ballastG = 0;
  if (base) {
    const s = stackFinal(base);
    const R = s[0].o;
    const lidR = R - 0.3;
    const lid = lidSolid(M, lidR, R - BASE.rimW / 2 - 0.4, LID_SCREWS, bool(p, 'felt'));
    const idx = parts.length;
    parts.push({ name: 'Bodemplaat', solid: lid, color: base.color, select: 'base' });
    // printed underside up: z = 0 of the lid faces the base (turned with the base)
    scene.push({ kind: 'part', part: idx, matrix: mul(translation(0, 0, BASE.lidT), mul(rotZ(((base.rot ?? 0) * 180) / Math.PI), rotX(180))) });
    masses.push({ m: grams(lid), z: BASE.lidT / 2 });
    rows.push(['–', 'Bodemplaat', `Ø${(2 * lidR).toFixed(0)} × ${BASE.lidT} mm`, colorName(base.color), 'onderkant boven']);
    const cavity = latheVolume(s, 0, base.h - BASE.top, 'inner') - Math.PI * 25 * (base.h - BASE.top);
    const density = str(p, 'ballast') === 'staal' ? 4.5 : str(p, 'ballast') === 'zand' ? 1.5 : 0;
    ballastG = (Math.max(0, cavity) / 1000) * density * 0.85;
    masses.push({ m: ballastG, z: base.z0 + (base.h - BASE.top) / 2 });
  }

  // printed tube: the pieces, from the cup at the socket end to the top cap or the base
  const tubeRows: { len: number; h: number }[] = [];
  let tubeTotal = 0;
  let topCapZ = stackTop + extra;
  if (tube && click) {
    const farEnd = isPendant ? topCapZ + tube.nut : base!.z0 + base!.h - tube.nut;
    const need = Math.abs(farEnd - cupRim);
    const lens = splitTube(tube, need, U.z, click.H);
    let zt = 0;
    let rt = 0;
    // the cup: its own colour, or (bare bulb, no kap around it) the colour of the part it carries
    const cupPick = COLOR_OPTIONS.some((o) => o.value === p.cupColor) ? str(p, 'cupColor') : null;
    const cupNext = isPendant ? all.find((q) => !q.chain) : [...all].reverse().find((q) => !q.chain);
    const cupColor = cupPick ?? (!hasKap && cupNext ? cupNext.color : null);
    lens.forEach((len, i) => {
      const pcs: TubePiece = { index: i + 1, len, cup: i === 0 ? click : null, female: i > 0, stub: true };
      const solid = tubePieceSolid(M, tube, pcs);
      const zOff = isPendant ? cupRim + zt : cupRim - zt;
      const rot = isPendant ? rt : -rt;
      let mat = mul(translation(0, 0, zOff), rotZ((rot * 180) / Math.PI));
      if (!isPendant) mat = mul(mat, rotX(180));
      const idx = parts.length;
      const name = lens.length > 1 ? `Schroefbuis ${i + 1}/${lens.length}${i === 0 ? ' met klik' : ''}` : 'Schroefbuis met klik';
      const color = i === 0 && cupColor ? cupColor : isPendant ? specs[0].color : str(p, 'baseColor');
      // an own cup colour is printed in PETG (it carries the socket, close to the bulb)
      parts.push({ name, solid, color, select: 'tube', ...(i === 0 ? { purpose: 'lamp' as const, ...(cupPick ? { material: 'petg-hf' } : {}) } : {}) });
      scene.push({ kind: 'part', part: idx, matrix: mat });
      const h = pieceHeight(tube, pcs);
      masses.push({ m: grams(solid), z: zOff + (dir * -h) / 2 });
      rows.push(['–', `${name.replace(' met klik', '')}${i === 0 ? ' · met klik voor de fitting' : ''}`, `Ø${(i === 0 ? 2 * click.Rc : tube.D).toFixed(0)} × ${h.toFixed(0)} mm`, colorName(color), i === 0 ? 'rechtop, dop op het bed' : 'rechtop']);
      tubeRows.push({ len, h });
      zt += len;
      rt += jointTurn(tube);
    });
    tubeTotal = zt;
    if (lens.length > 1) notes.push(`De schroefbuis is ${zt.toFixed(0)} mm lang en past niet in één keer op de ${printer.name}: hij is in ${lens.length} stukken gedeeld die in elkaar schroeven (de draad loopt over de naad door).`);
    const fn = fingerNote(click);
    if (fn) notes.push(fn);
  }

  // pendant extras: cap over the nut and the ceiling canopy (printed tube: the threaded top cap)
  const extras: Piece[] = [];
  // the cord cap: its own (matte) colour, like a coloured cylinder on the cord, or that of the top part
  const capPick = COLOR_OPTIONS.some((o) => o.value === p.capColor) ? str(p, 'capColor') : null;
  if (isPendant && !tube && bool(p, 'cableCap')) {
    const cap = newPiece('cap', 'Kapje trekontlasting', capPick ?? specs[0].color, CAP.h);
    if (capPick) cap.material = 'pla-matte';
    cap.minInner = CAP.holeR;
    cap.z0 = stackTop;
    extras.push(cap);
  }
  if (isPendant && tube) {
    const topPc = all[all.length - 1];
    const L = topCapLayout(tube);
    let R = L.minR;
    const grooves: Groove[] = [];
    if (topPc.role === 'shell' && extra <= 0) {
      R = Math.max(R, topPc.shell!.rims[1].ro + DISC.edge);
      grooves.push({ face: 0, r: topPc.shell!.rims[1].ro - c.shellWall / 2, hw: grooveHW(c.shellWall) });
    }
    checkFit('Topkapje', 2 * R, L.H);
    const solid = topCapSolid(M, tube, { R, grooves });
    const rot = meshed(topCapZ, false);
    const idx = parts.length;
    const capColor = capPick ?? topPc.color;
    parts.push({ name: 'Topkapje (trekontlasting)', solid, color: capColor, ...(capPick ? { material: 'pla-matte' } : {}), select: 'canopy' });
    scene.push({ kind: 'part', part: idx, matrix: mul(translation(0, 0, topCapZ), rotZ((rot * 180) / Math.PI)) });
    masses.push({ m: grams(solid), z: topCapZ + L.H / 2 });
    rows.push(['–', 'Topkapje (moer + trekontlasting)', `Ø${(2 * R).toFixed(0)} × ${L.H.toFixed(0)} mm`, colorName(capColor), 'rechtop']);
    topCapZ += L.H;
  }
  let canopyTop = (tube ? topCapZ : stackTop) + 60;
  if (isPendant && bool(p, 'canopy')) {
    const D = clamp(num(p, 'canopyD'), 60, 200);
    const H = clamp(num(p, 'canopyH'), 15, 60);
    const can = newPiece('canopy', 'Plafondkap', str(p, 'canopyColor'), H, { slot: 0, shape: 'canopy', kap: '', D, H, v: 0, n: 0, flip: false, tex: 'glad', texN: 0, color: str(p, 'canopyColor') });
    can.z0 = (tube ? topCapZ : stackTop + (bool(p, 'cableCap') ? CAP.h : 0)) + 250;
    if (tube) can.minInner = CANOPY.cable;
    canopyTop = can.z0 + H;
    extras.push(can);
  }
  for (const pc of extras) {
    // the canopy prints floor down; the cap whichever way needs least change
    pc.flipped = pc.role === 'cap' && orientationCost(pc, c, true) < orientationCost(pc, c, false) * 0.8;
    finish(pc, c);
    const printH = pc.final[pc.final.length - 1].z;
    let solid = latheSolid(M, pc.final, pc.pattern);
    if (pc.role === 'canopy') {
      const R = pc.spec!.D / 2;
      let spacing = clamp(num(p, 'canopyScrews'), 30, 200) / 2;
      // bosses stand on the flat part of the floor, inside the rounded bottom edge
      const maxS = R - Math.max(CANOPY.wall, Math.min(pc.h / 2, 10)) - CANOPY.boss - 1;
      if (spacing > maxS) {
        notes.push(`Schroefafstand plafondkap verkleind tot ${(2 * maxS).toFixed(0)} mm (past anders niet in de kap).`);
        spacing = maxS;
      }
      const centre = tube ? CANOPY.knot : BORE_R;
      if (spacing < CANOPY.boss + centre + 4) throw new UserError('De plafondkap is te klein voor de schroeven. Maak hem groter.');
      const bosses: Manifold[] = [];
      const holes: Manifold[] = [];
      for (const x of [-spacing, spacing]) {
        bosses.push(M.Manifold.cylinder(printH - CANOPY.floor, CANOPY.boss, CANOPY.boss, 32).translate([x, 0, CANOPY.floor - 0.5]));
        holes.push(M.Manifold.cylinder(printH + 1, CANOPY.screw / 2, CANOPY.screw / 2, 24).translate([x, 0, -0.5]));
        // countersunk head (90°) at the visible underside
        holes.push(M.Manifold.cylinder(2.3 + 0.01, 4.5, 2.25, 24).translate([x, 0, -0.01]));
      }
      if (tube) {
        // printed tube: no bought strain relief — a knot in the cord rests on a boss around the cable hole
        bosses.push(M.Manifold.cylinder(CANOPY.floor + CANOPY.knotH - 0.5, CANOPY.knot, CANOPY.knot - 1.5, 48).translate([0, 0, CANOPY.floor - 0.5]));
        holes.push(M.Manifold.cylinder(printH + 2, CANOPY.cable, CANOPY.cable, 24).translate([0, 0, -1]));
      }
      solid = M.Manifold.union([solid, ...bosses]).subtract(M.Manifold.union(holes));
    }
    const idx = parts.length;
    parts.push({ name: pc.name, solid, color: pc.color, ...(pc.material ? { material: pc.material } : {}), select: selectOf(pc) });
    scene.push({ kind: 'part', part: idx, matrix: placeMatrix(pc) });
    const maxO = Math.max(...pc.final.map((q) => q.o));
    rows.push(['–', pc.name, `Ø${(2 * maxO).toFixed(0)} × ${pc.h.toFixed(0)} mm`, colorName(pc.color), pc.flipped ? 'ondersteboven' : 'rechtop']);
  }

  // display only: tube (bought), socket, bulb, cable
  const tubeBottom = isPendant ? socketFace - 10 : base ? base.z0 + base.h - BASE.top - 10 : 0;
  const tubeTop = isPendant ? stackTop + 18 : socketFace + 10;
  const tubeL = Math.ceil((tubeTop - tubeBottom) / 5) * 5;
  if (!tube) scene.push({ kind: 'box', size: [10, 10, tubeTop - tubeBottom], position: [-5, -5, tubeBottom], color: '#8a8f98', material: 'ghost', label: 'Draadbuis M10x1' });
  if (click) {
    const ringZ = cupRim - dir * click.hookTop;
    scene.push({ kind: 'box', size: [2 * click.bodyR, 2 * click.bodyR, Math.abs(sockTop - mouth)], position: [-click.bodyR, -click.bodyR, Math.min(sockTop, mouth)], color: '#6b6f76', material: 'ghost', label: `Fitting ${socket.label}` });
    scene.push({ kind: 'box', size: [click.dims.ringD, click.dims.ringD, click.dims.ringH], position: [-click.dims.ringD / 2, -click.dims.ringD / 2, isPendant ? ringZ : ringZ - click.dims.ringH], color: '#6b6f76', material: 'ghost', label: 'Schroefring' });
  } else scene.push({ kind: 'box', size: [socket.d, socket.d, socket.h], position: [-socket.d / 2, -socket.d / 2, Math.min(socketFace, mouth)], color: '#6b6f76', material: 'ghost', label: `Fitting ${socket.label}` });
  scene.push({ kind: 'mesh', mesh: bulbMesh(glass, mouth, dir), color: '#f3d36b', material: 'ghost', label: bulb.label });
  const cordFrom = tube ? topCapZ : stackTop;
  if (isPendant) scene.push({ kind: 'box', size: [6, 6, Math.max(1, canopyTop - cordFrom)], position: [-3, -3, cordFrom], color: '#3a3d42', material: 'ghost', label: 'Snoer' });

  // ---- stability and weight
  const lampMass = bulb.mass + socket.mass + (tube ? 0 : tubeL * TUBE_G_PER_MM);
  masses.push({ m: lampMass, z: (sockTop + tip) / 2 });
  const total = masses.reduce((s, q) => s + q.m, 0);
  const zcm = masses.reduce((s, q) => s + q.m * q.z, 0) / Math.max(1, total);
  const lowest = Math.min(0, tip, kap2 ? kap2.z0 : 0, cupRim);
  const height = Math.max(stackTop, tip, tube && isPendant ? topCapZ : 0, kap2 ? kap2.z0 + kap2.h : 0) - lowest;
  const info: InfoBlock[] = [];
  const kv: [string, string][] = [
    ['Hoogte', `${height.toFixed(0)} mm${isPendant ? ' (zonder snoer)' : ''}`],
    ['Grootste diameter', `${Math.max(...all.filter((q) => q.final.length).map((q) => 2 * Math.max(...q.final.map((s) => s.o))), kap2 ? 2 * seam!.R : 0, 0).toFixed(0)} mm`],
    ['Lamp', `${bulb.label} · LED`],
    tube ? ['Schroefbuis', `${tubeTotal.toFixed(0)} mm${tubeRows.length > 1 ? ` in ${tubeRows.length} stukken` : ''} · ${threadInfo(tube)}`] : ['Draadbuis', `M10x1, ${tubeL} mm`],
    ['Gewicht ≈', `${(total / 1000).toFixed(2)} kg${ballastG > 0 ? ` (waarvan ${(ballastG / 1000).toFixed(2)} kg verzwaring)` : ''}`],
  ];
  if (shells.length) kv.push(['Holle sierdelen', `${shells.length}× ${c.shellVase ? 'vase mode' : `wand ${c.shellWall.toFixed(1)} mm`} · ≈ ${savedG.toFixed(0)} g minder filament dan massief`]);
  if (base) {
    const contact = stackFinal(base)[0].o * (bool(p, 'felt') ? 0.72 : 0.95);
    const tipAngle = (Math.atan2(contact, Math.max(1, zcm)) * 180) / Math.PI;
    kv.push(['Kantelhoek', `${tipAngle.toFixed(0)}° (zwaartepunt op ${zcm.toFixed(0)} mm)`]);
    if (tipAngle < 15) warnings.push(`De lamp is topzwaar: hij kantelt al bij ${tipAngle.toFixed(0)}°. Maak de voet breder of zwaarder, of de stapel lager/lichter.`);
    else if (tipAngle < 22) tips.push(`Kantelhoek ${tipAngle.toFixed(0)}°: stabiel genoeg op een vlakke tafel, maar een bredere of zwaardere voet maakt hem steviger.`);
    if (height > 4.5 * base.spec!.D) warnings.push(`De lamp is ${(height / base.spec!.D).toFixed(1)}× zo hoog als de voet breed is — dat oogt wankel. Een bredere voet helpt.`);
  } else if (total > 2000) {
    warnings.push(`De hanglamp weegt ≈ ${(total / 1000).toFixed(1)} kg: hang hem aan een plafondhaak met staalkabel, niet alleen aan het snoer.`);
  }
  if (kap2) kv.push(['Naad', `${isPendant ? 'onderkap' : 'bovenkap'} schroeft op de kap: Ø${(2 * seam!.R).toFixed(0)} mm, 2 gangen × 4 mm, speling ${seam!.c.toFixed(2)} mm${closed!.center ? `, op ${Math.abs(bulbCentre - (isPendant ? kapPiece!.z0 : kapPiece!.z0 + kapPiece!.h)).toFixed(0)} mm van het midden van de lamp` : ''}`]);
  if (kap2 && closed) {
    // the kap side is the top of a pendant (warm air out) and the bottom of a table lamp (cool air in)
    const opening = kap2.inward ? Math.PI * kap2.inward.rOpen ** 2 : 0;
    const kapSide = closed.vent === 'verborgen' ? (ceilVents ? ceilingVentArea(ceilVents) : 0) : kapVentArea;
    const otherSide = kap2.inward ? opening : closed.vent === 'verborgen' ? seamArea : kap2VentArea;
    const kapWhere = closed.vent === 'verborgen' ? (ceilVentsUnder ? `door het plafond van de kap, naar buiten onder ${ceilVentsUnder}` : 'door het plafond van de kap (gaatjes bovenop)') : 'ruitjes in de kap';
    const otherWhere = kap2.inward ? `de opening Ø${(2 * kap2.inward.rOpen).toFixed(0)} mm` : closed.vent === 'verborgen' ? 'sleufjes in de naad' : `gaatjes in de ${isPendant ? 'bodem' : 'top'}`;
    if (closed.vent === 'geen' && !kap2.inward) kv.push(['Ventilatie', 'geen (helemaal dicht)']);
    else {
      const part = (what: string, area: number, where: string) => (area > 0 ? `${what} ≈ ${area.toFixed(0)} mm² (${where})` : '');
      const out = isPendant ? part('uit', kapSide, kapWhere) : part('uit', otherSide, otherWhere);
      const inn = isPendant ? part('in', otherSide, otherWhere) : part('in', kapSide, kapWhere);
      const label = closed.vent === 'verborgen' ? 'verborgen' : closed.vent === 'gaatjes' ? 'zichtbare gaatjes' : 'alleen de opening';
      kv.push(['Ventilatie', `${label} · ${[out, inn].filter(Boolean).join(' · ')}`]);
    }
    if (closed.vent === 'geen' && !kap2.inward) warnings.push('Dichte lamp zonder ventilatie: gebruik alleen een LED-lamp tot ~5 W en print de kappen in PETG (PLA wordt zacht van de warmte).');
  }
  info.push({ kind: 'kv', title: 'Lamp', rows: kv });
  info.push({ kind: 'table', title: 'Printdelen (stapel van boven naar beneden)', headers: ['Seg.', 'Vorm', 'Maat', 'Kleur', 'Printstand'], rows: rows.reverse() });
  if (tube && click) {
    info.push({ kind: 'table', title: 'Benodigdheden', headers: ['#', 'Onderdeel'], rows: hardwarePrinted(isPendant, socket, click, bulb, bulbKey, !!base, bool(p, 'felt'), str(p, 'ballast'), bool(p, 'canopy'), ballastG) });
    info.push({ kind: 'text', title: 'Montage', text: assemblyPrinted({ base: !!base, kap: hasKap, layers: layerPieces.length + 1, shells: shells.length > 0, discs: all.some((q) => q.role === 'disc'), posts: all.some((q) => q.role === 'posts' && !q.chain), chain: chainPieces.length > 0, closed: !!kap2, pieces: tubeRows.length, extra }) });
  } else {
    info.push({ kind: 'table', title: 'Benodigdheden', headers: ['#', 'Onderdeel'], rows: hardware(isPendant, socket, bulb, bulbKey, tubeL, !!base, bool(p, 'felt'), str(p, 'ballast'), bool(p, 'canopy'), ballastG) });
    info.push({ kind: 'text', title: 'Montage', text: assembly(socket, !!base, useCover, hasKap, chainPieces.length > 0, all.some((q) => q.role === 'posts' && !q.chain), layerPieces.length + 1) });
  }

  warnings.push(...notes);
  tips.push('Alleen LED-lampen: PLA wordt zacht vanaf ~55 °C. Print kappen en delen dicht bij de lamp in PETG.');
  if (tube) {
    tips.push(
      'Print de schroefbuis rechtop met de dop op het bed, in PETG, 0,2 mm lagen en 3 wanden: de draad (45°) en de klik printen zonder support. Test de passing eerst met de pasproef.',
      'De schijven zijn moeren: draai ze met de hand vast tegen het holle deel eronder. De draad (2 gangen, 8 mm per slag) is zelfremmend, dus ze lopen niet vanzelf los.',
    );
    if (shells.length) {
      tips.push(
        c.shellVase
          ? `Holle sierdelen in vase mode: elk staat op een eigen printplaat (spiraalvaas werkt met één onderdeel per plaat). Download die plaat, zet in Bambu Studio bij Overige "Spiraalvaas" aan met 0 bodemlagen en de lijnbreedte van de buitenwand op ${dec(c.shellWall)} mm. Ze zijn open aan beide kanten; de schijven maken ze dicht.`
          : `Holle sierdelen: ${c.shellWall.toFixed(1)} mm wand (2–3 wandlijnen), 0% vulling, geen boven- of onderlagen nodig — ze zijn open aan beide kanten; de schijven maken ze dicht.`,
      );
    }
  } else {
    tips.push('Elk segment is een eigen printdeel: print ze in hun eigen kleur. De centreerkegels tussen de segmenten houden de stapel recht; de draadbuis klemt alles vast.');
  }
  if (kap2) {
    const v = closed!.vent;
    const air =
      v === 'verborgen'
        ? isPendant
          ? `De warme lucht ontsnapt verborgen door kanaaltjes in het plafond van de kap (naar buiten in de naad erboven) en ${kap2.inward ? 'de opening' : 'smalle sleufjes in de naad'} laat koele lucht binnen: van opzij zie je geen gaten.`
          : `Koele lucht komt verborgen binnen door kanaaltjes in de bodem van de kap (in de naad eronder) en de warme lucht ontsnapt door ${kap2.inward ? 'de opening' : 'smalle sleufjes in de naad'}: van opzij zie je geen gaten.`
        : v === 'gaatjes'
          ? 'De ventilatiegaatjes boven en onder houden de lucht in beweging.'
          : kap2.inward
            ? 'De opening ventileert; kies "Verborgen" voor een luchtstroom van onder naar boven.'
            : 'Zonder ventilatie: kies liever "Verborgen", dat zie je niet.';
    const swap = kap2.inward && 2 * kap2.inward.rOpen >= bulb.d + 4 ? 'Wissel de lamp door de opening' : `Draai de ${isPendant ? 'onderkap' : 'bovenkap'} los om de lamp te wisselen`;
    tips.push(`Dichte lamp: alleen LED-lampen (de warmte kan er niet goed uit). ${air} ${swap}.`);
    if (kap2.inward) tips.push(`${kap2.name.replace(/^\d+\. /, '')} met opening: print met de opening op het bed en de rand met schroefdraad boven; de bocht naar binnen is 45° (afgerond), dus geen support.`);
  }
  // how the kap prints: spiral vase plates, one-wall ranges in the 3MF
  const spiralPlans = plans.filter((q) => q.plan.mode === 'spiraal');
  const onePlans = plans.filter((q) => q.plan.mode === 'eenwand');
  const short = (n: string) => n.replace(/^\d+\. /, '');
  if (spiralPlans.length) {
    const how = spiralPlans.map((q) => `${short(q.name)}: ${q.plan.bottom} bodemlagen`).join(', ');
    tips.push(
      `Spiraalvaas (snelst, geen naad): ${how}. Elke kap staat op een eigen printplaat; download die plaat en zet in Bambu Studio bij Overige "Spiraalvaas" aan, met 0,2 mm lagen en de lijnbreedte van de buitenwand op ${dec(c.shadeWall)} mm. Het vlakke plafond (${dec(kapPiece?.ceil ?? VASE.ceil)} mm, met het gat voor de buis) zijn de bodemlagen; de fitting zit niet in de kap maar ${tube ? 'in de dop van de schroefbuis, die het plafond tegen het deel erboven klemt' : 'aan de draadbuis, die het plafond vastklemt'}.`,
    );
  }
  if (onePlans.length) {
    const how = onePlans.map((q) => `${short(q.name)} vanaf ${dec(q.plan.zone![0])} mm`).join(', ');
    tips.push(
      `Eén print, kap als één wand: het plafond print met je gewone instellingen, daarboven één wand van ${dec(c.shadeWall)} mm (${how}). Dat hoogtebereik staat al in de 3MF (Bambu Studio: objectlijst, hoogtebereik: 1 wandlus, 0% vulling, scarf-naad). Er blijft één naad; spiraalvaas is sneller en naadloos.${c.kapMode === 'spiraal' ? ' (Spiraalvaas kan hier niet: boven het plafond zit een draad, klikrand, lamellenrand, kartelrand of support, en spiraalvaas print alleen de buitenste lus.)' : ''}`,
    );
  }
  tips.push(
    plans.some((q) => q.plan.mode !== 'gewoon')
      ? 'Lamellen in wit PETG/PLA met 1–2 wandlussen en 0% infill laten het licht mooi door. Massieve segmenten: 2–3 wanden en 10–15% infill is genoeg.'
      : 'Kappen en lamellen in wit PETG/PLA met 1–2 wandlussen en 0% infill laten het licht mooi door. Massieve segmenten: 2–3 wanden en 10–15% infill is genoeg.',
    'Bollen en koepels hebben aan de onderkant een kegel van 45°: zo printen ze zonder support.',
  );
  if (kapPiece?.layer) {
    const used = [kapPiece, ...layerPieces].map((q) => q.layer!).filter(isShaded);
    tips.push(
      layerPieces.length
        ? `Kap in ${layerPieces.length + 1} lagen: print elke laag apart in doorschijnend PLA of PETG ("translucent"/"clear"). Een wand van 0,8–1,6 mm laat het meeste licht door; de tussenruimte van ${layers.gap} mm geeft de moiré.`
        : 'Patroonkap: print in doorschijnend PLA of PETG; een wand van 0,8–1,6 mm laat het meeste licht door.',
    );
    if (used.some((q) => RELIEF_PATS.has(q.pat))) tips.push(`Golven en plissé hebben overal dezelfde wanddikte: ${c.kapMode === 'gewoon' ? '1–2 wandlussen en 0% infill, of kies bij Kap printen "Echte vase mode"' : 'ze printen als één wandlijn'}.`);
    const open = (q: LayerSpec) => HOLEABLE.has(q.pat) && q.holes;
    if (used.some((q) => THICK_PATS.has(q.pat) && !open(q))) tips.push('Strepen, raster, stippen en honingraat zijn dikke en dunne wand: zet 2–3 wandlussen en 100% infill (of "gap fill" aan), dan worden de dikke delen massief en zie je het patroon als licht en donker. Niet in vase mode.');
    if (used.some(open)) tips.push('Doorbroken lagen: elk gaatje loopt aan de bovenkant (zoals geprint) spits toe onder 56°, dus het print zonder support.');
  }
  if (specs.some((s) => s.tex === 'plisse' || s.tex === 'ribbels')) tips.push('Fijne plissé: print met 0,12–0,16 mm laaghoogte en zet "naad" op "achter" of "uitgelijnd" zodat de naad in een vouw valt.');
  return { parts, scene, info, tips, warnings, defaultView: 'assembly' };
}

/** Decimal comma, one decimal (0,9 mm). */
const dec = (v: number) => v.toFixed(1).replace('.', ',');

/** Floor of the second shade of a closed lamp (mm). */
const CLOSED_FLOOR = 2;
/** Visible vents of a closed lamp: diamonds (half diagonal a) around the kap near its ceiling. */
const VISIBLE = { n: 10, a: 2.6 };

function hardwarePrinted(isPendant: boolean, socket: Socket, click: Click, bulb: Bulb, bulbKey: string, base: boolean, felt: boolean, ballast: string, canopy: boolean, ballastG: number): (string | number)[][] {
  const d = click.dims;
  const rows: (string | number)[][] = [
    [1, `Fitting ${socket.label} met buitendraad en losse schroefring (richtmaten: fitting Ø${d.bodyD} × ${d.H} mm, ring Ø${d.ringD} × ${d.ringH} mm — meet de jouwe na)`],
    [1, `LED-lamp ${bulb.label.split(' —')[0]} ${socket.label} (${bulbKey === 'g9' ? 'G9 LED' : 'max. ~8 W LED'})`],
    [1, isPendant ? 'Snoer 2 × 0,75 mm² (dubbel geïsoleerd, rond Ø6–7 mm), lengte naar wens' : 'Snoer 2 × 0,75 mm² (Ø6–7 mm) met stekker en snoerschakelaar, ~2 m'],
  ];
  if (isPendant && canopy) rows.push([2, 'Schroef 4 × 40 mm platkop + plug (plafondkap)'], [1, 'Lasklem (Wago) voor de aansluiting in de plafonddoos']);
  if (base) {
    rows.push([3, 'Spaanplaatschroef 3 × 12 mm platkop (bodemplaat)']);
    if (felt) rows.push([4, 'Viltjes Ø20 mm']);
    if (ballast !== 'geen') rows.push(['≈', `${(ballastG / 1000).toFixed(2)} kg ${ballast === 'staal' ? 'stalen ringen / loodvrije kogels' : 'zand (in een zakje)'} als verzwaring`]);
  }
  return rows;
}

interface AssemblyPrinted {
  base: boolean;
  kap: boolean;
  layers: number;
  shells: boolean;
  discs: boolean;
  posts: boolean;
  chain: boolean;
  closed: boolean;
  pieces: number;
  extra: number;
}

function assemblyPrinted(o: AssemblyPrinted): string {
  const steps: string[] = [];
  const n = () => `${steps.length + 1}. `;
  if (o.pieces > 1) steps.push(`${n()}Schroef de ${o.pieces} stukken van de schroefbuis stevig in elkaar (het stuk met de dop onderaan): de draad loopt over de naad door.`);
  steps.push(`${n()}Trek het snoer door de buis ${o.base ? '' : 'van boven naar beneden '}en sluit de fitting aan (bruin aan het middencontact).`);
  steps.push(`${n()}Draai de schroefring helemaal omhoog op de fitting, tegen de kop. Duw de fitting met de ring in de dop aan het eind van de buis tot de lipjes onder de ring klikken. Eruit: de fitting uit de ring draaien of de lipjes iets openbuigen.`);
  if (o.base) steps.push(`${n()}Zet de buis ondersteboven (dop onder) en bouw de lamp ondersteboven op.`);
  if (o.kap) steps.push(`${n()}Schuif de kap over de buis tot op de schouder van de dop${o.layers > 1 ? `; daarna laag 2${o.layers > 2 ? ' en laag 3' : ''} (de binnenste laag ligt op de dop)` : ''}.`);
  if (o.shells || o.discs) {
    steps.push(`${n()}Schuif de sierdelen er één voor één op, ${o.base ? 'segment 1 eerst' : 'het hoogste segmentnummer eerst'}. Draai na elk hol deel de schijf erboven vast: de schijven zijn moeren die de holle delen klemmen, de rand valt in de groef. Massieve delen schuiven er gewoon over.`);
  } else steps.push(`${n()}Schuif de segmenten er één voor één op, ${o.base ? 'segment 1 eerst' : 'het hoogste segmentnummer eerst'}.`);
  if (o.extra > 0) steps.push(`${n()}Draai de klemschijf vast tegen de stapel; de buis loopt daarna nog ${o.extra.toFixed(0)} mm door.`);
  if (o.base) {
    steps.push(`${n()}Draai als laatste de voet op het eind van de buis tot alles vastzit, en leid het snoer door de sleuf naar buiten.`);
    steps.push(`${n()}Zet de lamp rechtop, vul de holte met verzwaring en schroef de bodemplaat met 3 schroeven vast. Plak de viltjes in de uitsparingen.`);
  } else {
    steps.push(`${n()}Draai het topkapje op de buis tot alles vastzit. Leg net boven de buis een stevige knoop in het snoer (of zet er een kabelbinder strak omheen): die rust op de buis en draagt de lamp, nooit de aansluitdraden.`);
    steps.push(`${n()}Plafondkap: haal het snoer erdoor, leg een knoop boven de bodem (op het nokje), schroef de kap tegen het plafond en sluit aan met lasklemmen.`);
  }
  if (o.closed) steps.push(`${n()}Draai de lamp in en schroef de ${o.base ? 'bovenkap' : 'onderkap'} op de kap (rechtsom, tot de naad dicht is). Losdraaien om de lamp te wisselen.`);
  if (o.posts) steps.push('Stijlen: steek ze in de gaatjes van de delen erboven en eronder; de schijven klemmen alles vast.');
  if (o.chain) steps.push('Lamellen: lijm de stijlen in de rand van de kap en in de lamellen (secondelijm of 2K-lijm), afwisselend een lamel en een set stijlen.');
  steps.push('Laat de aansluiting op het lichtnet door een vakkundig iemand controleren. Alleen LED-lampen.');
  return steps.join('\n');
}

/** Fit test: a short tube end with the click cup, a disc nut, a coupling piece and two seam rings. */
function buildFitTest(p: Params, { M }: Parameters<ToolDef['build']>[1]): BuildOutput {
  const notes: string[] = [];
  const s = tubeSys(p);
  const sockKey = SOCKETS[str(p, 'socket')] ? str(p, 'socket') : 'e27';
  if (sockKey === 'g9') throw new UserError('Een G9-fitting heeft geen schroefring om in de dop te klikken. Kies een E27- of E14-fitting met buitendraad.');
  const click = clickOf(fitDims(p, sockKey, notes), s);
  const P = s.thread.pitch;
  const end: TubePiece = { index: 1, len: validLen(s, Math.ceil((click.H + 14 + s.take) / P)), cup: click, female: false, stub: true };
  const coupler: TubePiece = { index: 2, len: validLen(s, Math.ceil((s.stub.depth + 12 + s.take) / P)), cup: null, female: true, stub: false };
  const parts: PartOut[] = [];
  const scene: SceneItem[] = [];
  const W = '#f2efe8';
  const at = (x: number, z: number, rot: number, flip = false) => {
    const m = mul(translation(x, 0, z), rotZ((rot * 180) / Math.PI));
    return flip ? mul(m, rotX(180)) : m;
  };
  parts.push({ name: 'Pasproef buiseinde met klik', solid: tubePieceSolid(M, s, end), color: W, select: 'tube', purpose: 'lamp' });
  scene.push({ kind: 'part', part: 0, matrix: at(0, 0, 0) });
  const zDisc = click.H + 2;
  parts.push({ name: 'Pasproef schijfmoer', solid: discSolid(M, s, { R: s.hubR + 9, t: DISC.t, hub: DISC.nut - DISC.t, grooves: [] }), color: '#c8693f', select: 'tube' });
  scene.push({ kind: 'part', part: 1, matrix: at(0, zDisc, meshTurn(s.thread, { z: 0, rot: 0, flip: false }, { z: zDisc, flip: false })) });
  parts.push({ name: 'Pasproef koppelstuk', solid: tubePieceSolid(M, s, coupler), color: W, select: 'tube' });
  scene.push({ kind: 'part', part: 2, matrix: at(0, end.len, jointTurn(s)) });
  // seam rings of a closed lamp (small, the same thread and play)
  const seam = seamOf(40, closedOf({ ...p, closed: true })!.c);
  const flange = 3;
  const male = M.Manifold.union([
    wallSolid(M, { segs: seam.segs, rings: [{ z: 0, r: () => seam.R - 0.5 }, { z: 0.5, r: () => seam.R }, { z: flange, r: () => seam.R }] }, { segs: 96, rings: [{ z: 0, r: () => seam.neckIn }, { z: flange, r: () => seam.neckIn }] }),
    neckSolid(M, seam, flange),
  ]);
  const Hf = seam.depth + 2;
  const female = wallSolid(
    M,
    { segs: seam.segs, rings: [{ z: 0, r: () => seam.R - 0.5 }, { z: 0.5, r: () => seam.R }, { z: Hf, r: () => seam.R }] },
    { segs: seam.segs, rings: [{ z: 0, r: () => seam.bandIn - 1 }, { z: Hf - seam.depth, r: () => seam.bandIn - 1 }, ...bandRings(seam, Hf)] },
  );
  const x = click.Rc + seam.R + 15;
  parts.push({ name: 'Pasproef naadring (buitendraad)', solid: male, color: W, select: 'tube' });
  scene.push({ kind: 'part', part: 3, matrix: at(x, 0, 0) });
  parts.push({ name: 'Pasproef naadring (binnendraad)', solid: female, color: '#c8693f', select: 'tube' });
  scene.push({ kind: 'part', part: 4, matrix: at(x, flange + Hf, meshTurn(SEAM_THREAD, { z: 0, rot: 0, flip: false, phase: flange }, { z: flange + Hf, flip: true, phase: Hf }), true) });
  const d = click.dims;
  scene.push({ kind: 'box', size: [d.bodyD, d.bodyD, d.H], position: [-d.bodyD / 2, -d.bodyD / 2, click.mouth], color: '#6b6f76', material: 'ghost', label: `Fitting ${sockKey.toUpperCase()}` });
  const fn = fingerNote(click);
  if (fn) notes.push(fn);
  const info: InfoBlock[] = [
    {
      kind: 'kv',
      title: 'Pasproef',
      rows: [
        ['Schroefbuis', threadInfo(s)],
        ['Klik', `ring Ø${d.ringD} × ${d.ringH} mm, ${click.fingers} lipjes grijpen ${(d.ringD / 2 - click.hookR).toFixed(1)} mm onder de ring`],
        ['Naad', `Ø${(2 * seam.R).toFixed(0)} mm, 2 gangen × 4 mm, speling ${seam.c.toFixed(2)} mm`],
      ],
    },
    {
      kind: 'text',
      title: 'Zo test je',
      text: [
        '1. Draai de schroefring helemaal omhoog op je fitting en druk de fitting in de dop: de lipjes moeten onder de ring klikken en de fitting mag niet meedraaien als je een lamp indraait.',
        '2. Draai de schijfmoer over de draad tot de schouder en terug: soepel, zonder te wiebelen.',
        '3. Draai het koppelstuk op de stomp tot het vastzit en draai de schijfmoer over de naad: de draad moet doorlopen.',
        '4. Draai de twee naadringen in elkaar: dat is de schroefdraad tussen de kappen van een dichte lamp.',
        'Te stroef? Zet Draadspeling (of Speling naad) 0,05–0,1 mm hoger. Te los? Lager. Past de fitting niet? Kies "Eigen maten" bij Fitting (klik) en meet de ring en de kop na.',
      ].join('\n'),
    },
  ];
  return {
    parts,
    scene,
    info,
    tips: ['Print de pasproef met dezelfde instellingen en hetzelfde filament als de lamp (PETG, 0,2 mm lagen), de buis rechtop met de dop op het bed.'],
    warnings: notes,
    defaultView: 'plate',
  };
}

const LID_SCREWS = [Math.PI / 2, Math.PI / 2 + TAU / 3, Math.PI / 2 + (2 * TAU) / 3];

const colorName = (hex: string) => COLOR_OPTIONS.find((o) => o.value === hex)?.label.split(' (')[0] ?? hex;

function hardware(isPendant: boolean, socket: Socket, bulb: Bulb, bulbKey: string, tubeL: number, base: boolean, felt: boolean, ballast: string, canopy: boolean, ballastG: number): (string | number)[][] {
  const rows: (string | number)[][] = [
    [1, `Holle draadbuis M10x1 (Ø10 mm), ${tubeL} mm — op maat zagen en ontbramen`],
    [isPendant ? 1 : 2, 'Moer M10x1 (+ sluitring Ø20 mm)'],
    [1, `Fitting ${socket.label} met M10x1-binnendraad (nippelmontage)`],
    [1, `LED-lamp ${bulb.label.split(' —')[0]} ${socket.label} (${bulbKey === 'g9' ? 'G9 LED' : 'max. ~8 W LED'})`],
    [1, isPendant ? 'Snoer 2 × 0,75 mm² (dubbel geïsoleerd), lengte naar wens' : 'Snoer 2 × 0,75 mm² met stekker en snoerschakelaar, ~2 m'],
  ];
  if (isPendant) {
    rows.push([1, 'Trekontlasting / kabelwartel M10x1 op de buis (boven)']);
    if (canopy) rows.push([1, 'Trekontlasting M10x1 + kort draadeind en moer in de plafondkap'], [2, 'Schroef 4 × 40 mm platkop + plug'], [1, 'Lasklem (Wago) voor de aansluiting in de plafonddoos']);
  }
  if (base) {
    rows.push([3, 'Spaanplaatschroef 3 × 12 mm platkop (bodemplaat)']);
    if (felt) rows.push([4, 'Viltjes Ø20 mm']);
    if (ballast !== 'geen') rows.push(['≈', `${(ballastG / 1000).toFixed(2)} kg ${ballast === 'staal' ? 'stalen ringen / loodvrije kogels' : 'zand (in een zakje)'} als verzwaring`]);
  }
  return rows;
}

function assembly(socket: Socket, base: boolean, cover: boolean, kap: boolean, chain: boolean, posts: boolean, layers: number): string {
  const steps: string[] = [];
  if (base) {
    steps.push('1. Steek de draadbuis van onderen door de voet en zet hem in de holte vast met sluitring + moer.');
    steps.push('2. Schuif de segmenten van onder naar boven over de buis (segment met het hoogste nummer eerst). De kegelvormige nokjes vallen in elkaars uitsparing.');
    steps.push(`3. ${cover ? 'Schuif de fittingkraag erop en d' : 'D'}raai de ${socket.label}-fitting op de buis: die klemt de stapel vast. Contramoer eronder als je wilt.`);
    steps.push('4. Trek het snoer door de buis, sluit de fitting aan (trekontlasting in de fitting!) en leid het snoer in de voet door de sleuf naar buiten.');
    steps.push('5. Vul de holte met verzwaring en schroef de bodemplaat met 3 schroeven vast. Plak de viltjes in de uitsparingen.');
  } else {
    steps.push('1. Schuif de segmenten van boven naar beneden over de draadbuis (segment 1 bovenaan) en zet ze boven vast met sluitring + moer.');
    steps.push(`2. ${kap ? 'Onder de kap' : cover ? 'Onder de fittingkraag' : 'Onderaan'} draai je de ${socket.label}-fitting op de buis: die klemt de stapel vast.`);
    steps.push('3. Trek het snoer van boven door de buis en sluit de fitting aan. Zet boven een trekontlasting (kabelwartel M10x1) op de buis — de lamp hangt aan die trekontlasting, nooit aan de aansluitdraden.');
    steps.push('4. De plafondkap hangt aan een tweede trekontlasting; schroef hem met twee schroeven tegen het plafond en sluit aan met lasklemmen.');
  }
  if (layers > 1) steps.push(`Kap in lagen: schuif eerst de buitenste kap op de buis, dan laag 2${layers > 2 ? ' en laag 3' : ''}. Het kegeltje onder elke plafondschijf valt in de uitsparing van de volgende laag, zo blijven de lagen in het midden; de fitting klemt ze tegen elkaar. Draai een laag een stukje rond voor een ander moiré-beeld.`);
  if (posts) steps.push('Stijlen: steek ze in de gaatjes van de segmenten erboven en eronder; de buis houdt alles op zijn plek.');
  if (chain) steps.push('Lamellen: lijm de stijlen in de rand van de kap en in de lamellen (secondelijm of 2K-lijm), afwisselend een lamel en een set stijlen.');
  steps.push('Laat de aansluiting op het lichtnet door een vakkundig iemand controleren. Alleen LED-lampen.');
  return steps.join('\n');
}

// ---------------------------------------------------------------------------
// Presets and randomize

const slot = (
  i: number,
  s: Partial<{ shape: string; kap: string; D: number; H: number; v: number; n: number; flip: boolean; tex: string; texN: number; color: string; mat: string; groove: number; round: number; scallop: number; prof: string; split: string }>,
): Partial<Params> => {
  const out: Partial<Params> = {};
  if (s.shape !== undefined) out[`s${i}Shape`] = s.shape;
  if (s.kap !== undefined) out[`s${i}Kap`] = s.kap;
  if (s.D !== undefined) out[`s${i}D`] = s.D;
  if (s.H !== undefined) out[`s${i}H`] = s.H;
  if (s.v !== undefined) out[`s${i}Var`] = s.v;
  if (s.n !== undefined) out[`s${i}N`] = s.n;
  if (s.flip !== undefined) out[`s${i}Flip`] = s.flip;
  out[`s${i}Tex`] = s.tex ?? 'glad';
  if (s.texN !== undefined) out[`s${i}TexN`] = s.texN;
  if (s.color !== undefined) out[`s${i}Color`] = s.color;
  if (s.mat !== undefined) out[`s${i}Mat`] = s.mat;
  if (s.groove !== undefined) out[`s${i}Groove`] = s.groove;
  if (s.round !== undefined) out[`s${i}Round`] = s.round;
  if (s.scallop !== undefined) out[`s${i}Scallop`] = s.scallop;
  if (s.prof !== undefined) out[`s${i}Prof`] = s.prof;
  if (s.split !== undefined) out[`s${i}Split`] = s.split;
  return out;
};
const stack = (...slots: Parameters<typeof slot>[1][]): Partial<Params> => Object.assign({ count: slots.length }, ...slots.map((s, i) => slot(i + 1, s)));

const W = '#f2efe8';
const TERRA = '#c8693f';
const TEAL = '#2f7f7a';
const SAND = '#d8c3a0';
const YELLOW = '#e8b931';
const RED = '#c8352e';
const BLUE = '#2f5aa8';
const BLACK = '#2b2b2e';
const PINK = '#e7a3b0';
const SAGE = '#8fae8b';
const ORANGE = '#e07b39';
const GREEN = '#3f8f55';

const presets: Preset[] = [
  {
    name: 'Bloemetjeslamp (tafel)',
    values: {
      lampType: 'table', socket: 'e27', bulb27: 'g95', baseShape: 'koepel', baseD: 150, baseH: 44, baseColor: SAGE,
      ...stack(
        { shape: 'bloem', D: 130, H: 16, n: 8, v: 50, color: PINK },
        { shape: 'bol', D: 74, H: 62, v: 20, color: YELLOW },
        { shape: 'kussen', D: 112, H: 28, v: 60, color: SAGE },
        { shape: 'bloem', D: 150, H: 16, n: 6, v: 60, color: TERRA },
      ),
    },
  },
  {
    name: 'Totem plissé (tafel)',
    values: {
      lampType: 'table', socket: 'e27', bulb27: 'g125', baseShape: 'kegel', baseD: 170, baseH: 45, baseColor: TERRA, texDepth: 1.2,
      ...stack(
        { shape: 'tol', D: 130, H: 100, n: 1, v: 10, tex: 'plisse', texN: 120, color: TERRA },
        { shape: 'bol', D: 110, H: 92, v: 25, tex: 'plisse', texN: 140, color: W },
        { shape: 'cilinder', D: 96, H: 60, v: 20, tex: 'ringen', texN: 7, color: TEAL },
        { shape: 'boog', D: 120, H: 80, v: 60, flip: true, tex: 'plisse', texN: 110, color: SAND },
      ),
    },
  },
  {
    name: 'Totem hanglamp',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', texDepth: 1.2,
      ...stack(
        { shape: 'bol', D: 90, H: 72, v: 25, tex: 'plisse', texN: 100, color: TEAL },
        { shape: 'diabolo', D: 120, H: 70, n: 1, v: 35, tex: 'plisse', texN: 120, color: TERRA },
        { shape: 'cilinder', D: 104, H: 36, v: 30, tex: 'ringen', texN: 4, color: SAND },
        { shape: 'kap', kap: 'koepel', D: 230, H: 125, tex: 'plisse', texN: 160, color: W },
      ),
    },
  },
  {
    name: 'Memphis (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'g95', canopyColor: YELLOW,
      ...stack(
        { shape: 'koepel', D: 170, H: 62, v: 25, color: YELLOW },
        { shape: 'stijlen', D: 80, H: 34, n: 3, v: 20, color: BLACK },
        { shape: 'schijf', D: 240, H: 8, v: 30, color: RED },
        { shape: 'stijlen', D: 80, H: 34, n: 3, v: 20, color: BLACK },
        { shape: 'schijf', D: 200, H: 8, v: 30, color: BLUE },
        { shape: 'hals', D: 26, H: 30, color: BLACK },
        { shape: 'kap', kap: 'cilinder', D: 140, H: 70, color: RED },
      ),
    },
  },
  {
    name: 'Lagenkoepel (louvre)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'g95', shadeWall: 1.4,
      ...stack(
        { shape: 'cilinder', D: 40, H: 30, v: 40, color: W },
        { shape: 'kap', kap: 'koepel', D: 260, H: 110, color: W },
        { shape: 'stijlen', D: 220, H: 22, n: 4, v: 10, color: W },
        { shape: 'lamel', D: 230, H: 8, v: 15, color: W },
        { shape: 'stijlen', D: 190, H: 22, n: 4, v: 10, color: W },
        { shape: 'lamel', D: 200, H: 8, v: 15, color: W },
        { shape: 'stijlen', D: 160, H: 22, n: 4, v: 10, color: W },
        { shape: 'lamel', D: 170, H: 8, v: 15, color: W },
      ),
    },
  },
  {
    name: 'Ziggurat (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', canopyColor: TERRA,
      ...stack(
        { shape: 'bol', D: 54, H: 44, v: 30, color: BLACK },
        { shape: 'hals', D: 24, H: 30, color: BLACK },
        { shape: 'kap', kap: 'trap', D: 250, H: 150, n: 5, v: 25, color: TERRA },
      ),
    },
  },
  {
    name: 'Geribbelde klok (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'st64', texDepth: 1.6,
      ...stack(
        { shape: 'cilinder', D: 44, H: 34, v: 30, color: BLACK },
        { shape: 'kap', kap: 'klok', D: 240, H: 170, v: 20, tex: 'ribbels', texN: 48, color: W },
      ),
    },
  },
  {
    name: 'Schijven en halve bol (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'p45e27',
      ...stack(
        { shape: 'bol', D: 60, H: 50, v: 30, color: BLACK },
        { shape: 'hals', D: 24, H: 26, color: BLACK },
        { shape: 'schijf', D: 190, H: 8, v: 40, color: SAGE },
        { shape: 'stijlen', D: 60, H: 26, n: 3, v: 20, color: BLACK },
        { shape: 'schijf', D: 160, H: 8, v: 40, color: YELLOW },
        { shape: 'kap', kap: 'koepel', D: 170, H: 85, color: W },
      ),
    },
  },
  {
    name: 'Tandwiel & kussen (tafel)',
    values: {
      lampType: 'table', socket: 'e27', bulb27: 'g80', baseShape: 'trap', baseD: 150, baseH: 40, baseColor: BLUE,
      ...stack(
        { shape: 'tandwiel', D: 120, H: 14, n: 18, v: 50, color: YELLOW },
        { shape: 'kussen', D: 100, H: 40, v: 60, color: BLUE },
        { shape: 'tandwiel', D: 140, H: 14, n: 22, v: 50, color: RED },
        { shape: 'bol', D: 80, H: 70, v: 25, color: YELLOW },
      ),
    },
  },
  {
    name: 'Uplight met plissé kap (tafel)',
    values: {
      lampType: 'table', socket: 'e14', bulb14: 'g45', baseShape: 'schijf', baseD: 130, baseH: 36, baseColor: BLACK,
      ...stack(
        { shape: 'kap', kap: 'kegel', D: 200, H: 110, v: 10, tex: 'plisse', texN: 90, color: W },
        { shape: 'hals', D: 24, H: 120, color: BLACK },
        { shape: 'tol', D: 76, H: 90, n: 2, v: 30, color: BLACK },
      ),
    },
  },
  {
    name: 'Moiré golven (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', shadeWall: 1, layers: '2', layerGap: 6,
      kl1Pat: 'golfOp', kl1N: 28, kl1Depth: 2, kl1Twist: 40,
      kl2Pat: 'golfRond', kl2N: 5, kl2Up: 8, kl2Depth: 1.6, kl2Len: 94, kl2Color: W,
      ...stack(
        { shape: 'cilinder', D: 44, H: 30, v: 30, color: BLACK },
        { shape: 'kap', kap: 'klok', D: 230, H: 170, v: 30, color: W },
      ),
    },
  },
  {
    name: 'Raster in golf (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', shadeWall: 1, layers: '2', layerGap: 5,
      kl1Pat: 'golfRond', kl1N: 4, kl1Up: 6, kl1Depth: 2,
      kl2Pat: 'raster', kl2N: 40, kl2Depth: 1.2, kl2Holes: false, kl2Len: 100, kl2Color: W,
      ...stack(
        { shape: 'bol', D: 56, H: 46, v: 30, color: TEAL },
        { shape: 'kap', kap: 'cilinder', D: 200, H: 160, v: 30, color: W },
      ),
    },
  },
  {
    name: 'Stippen in een gladde kap (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', shadeWall: 1.2, layers: '2', layerGap: 8,
      kl1Pat: 'glad',
      kl2Pat: 'stippen', kl2N: 32, kl2Holes: true, kl2Len: 88, kl2Color: YELLOW,
      ...stack(
        { shape: 'cilinder', D: 40, H: 26, v: 40, color: W },
        { shape: 'kap', kap: 'koepel', D: 240, H: 130, color: W },
      ),
    },
  },
  {
    name: 'Drie lagen honingraat (tafel)',
    values: {
      lampType: 'table', socket: 'e14', bulb14: 'g45', baseShape: 'schijf', baseD: 150, baseH: 40, baseColor: BLACK, shadeWall: 1, layers: '3', layerGap: 5,
      kl1Pat: 'strepen', kl1N: 36, kl1Depth: 1, kl1Twist: 90,
      kl2Pat: 'hex', kl2N: 30, kl2Depth: 1.2, kl2Len: 92, kl2Color: W,
      kl3Pat: 'golfOp', kl3N: 20, kl3Depth: 1.6, kl3Twist: -60, kl3Len: 82, kl3Color: PINK,
      ...stack(
        { shape: 'kap', kap: 'cilinder', D: 190, H: 150, color: W },
        { shape: 'hals', D: 24, H: 60, color: BLACK },
        { shape: 'tol', D: 76, H: 70, n: 2, v: 40, color: BLACK },
      ),
    },
  },
  {
    name: 'Dichte bol (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', closed: true, closedShape: 'spiegel', centerBulb: true,
      ...stack(
        { shape: 'cilinder', D: 46, H: 30, v: 40, color: W },
        { shape: 'kap', kap: 'koepel', D: 250, H: 125, tex: 'ribbels', texN: 64, color: W },
      ),
    },
  },
  {
    name: 'Dichte dubbele kegel (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', closed: true, closedShape: 'spiegel', centerBulb: true, canopyColor: ORANGE,
      ...stack(
        { shape: 'bol', D: 60, H: 48, v: 30, color: ORANGE },
        { shape: 'kap', kap: 'kegel', D: 230, H: 120, v: 10, tex: 'plisse', texN: 120, color: ORANGE },
      ),
    },
  },
  {
    name: 'Dichte bol met opening (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'g95', closed: true, closedShape: 'binnen', closedWall: 'kap', closedDrop: 30, closedOpen: 120, centerBulb: true, vent: 'verborgen',
      ...stack(
        { shape: 'cilinder', D: 46, H: 30, v: 40, color: W },
        { shape: 'kap', kap: 'koepel', D: 250, H: 125, tex: 'ribbels', texN: 64, color: W },
      ),
    },
  },
  {
    name: 'Gele koker (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', capColor: YELLOW, canopyColor: YELLOW, shadeWall: 1, layers: '2', layerGap: 4,
      kl1Pat: 'segment', kl2Pat: 'glad', kl2Len: 122, kl2Color: GREEN, kl2Mat: 'mat',
      ...stack(
        { shape: 'schijf', D: 146, H: 8, v: 40, color: W, mat: 'mat' },
        { shape: 'kap', kap: 'geribbeld', D: 140, H: 210, v: 55, n: 28, groove: 42, round: 85, color: W },
      ),
    },
  },
  {
    name: 'Rode kartelkap (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', capColor: RED, canopyColor: RED, shadeWall: 1,
      ...stack({ shape: 'kap', kap: 'geribbeld', D: 150, H: 175, v: 60, n: 26, groove: 40, round: 90, scallop: 24, color: W }),
    },
  },
  {
    name: 'Roze ring met blote lamp (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'g95', capColor: PINK, canopyColor: PINK, cupColor: BLUE,
      ...stack(
        { shape: 'ribring', D: 210, H: 16, v: 35, n: 40, groove: 42, round: 90, color: W },
        { shape: 'schijf', D: 84, H: 18, v: 60, color: BLUE, mat: 'mat' },
      ),
    },
  },
  {
    name: 'Blauw-oranje ring (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', capColor: BLUE, canopyColor: BLUE,
      ...stack(
        { shape: 'schijf', D: 120, H: 8, v: 30, color: ORANGE, mat: 'mat' },
        { shape: 'ribring', D: 230, H: 14, v: 35, n: 44, groove: 42, round: 90, color: W },
        { shape: 'kap', kap: 'cilinder', D: 170, H: 150, v: 0, color: W, mat: 'mat' },
      ),
    },
  },
  {
    name: 'Bol kap om de lamp (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', capColor: SAGE, canopyColor: SAGE,
      ...stack(
        { shape: 'cilinder', D: 48, H: 30, v: 40, color: SAGE, mat: 'mat' },
        { shape: 'kap', kap: 'bol', D: 240, H: 175, v: 25, tex: 'ribbels', texN: 72, color: W, split: 'druppel' },
      ),
    },
  },
  {
    name: 'Getekende kap met afgeschuinde hoeken (hanglamp)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', capColor: BLACK, canopyColor: BLACK,
      ...stack(
        { shape: 'eigen', D: 60, H: 40, color: BLACK, mat: 'mat', prof: 'g40_700-0k_1000-350a3_1000-700a3_560-1000k' },
        { shape: 'kap', kap: 'eigen', D: 230, H: 170, color: W, prof: 'g40_560-0k_1000-230a10_1000-640a10_330-1000k', split: 'delen' },
      ),
    },
  },
  {
    name: 'Getekende vazen (tafel)',
    values: {
      lampType: 'table', socket: 'e14', bulb14: 'g45', baseColor: TEAL,
      ...stack(
        { shape: 'kap', kap: 'kegel', D: 190, H: 100, v: 35, color: W },
        { shape: 'eigen', D: 96, H: 90, color: TEAL, prof: 'g55_560-0_900-180_1000-420_760-760_520-1000' },
        { shape: 'eigen', D: 120, H: 60, color: SAND, prof: 'g30_800-0k_1000-500f12_800-1000k' },
      ),
    },
  },
  {
    name: 'Lange totem (hanglamp, buis in 2 stukken)',
    values: {
      lampType: 'pendant', socket: 'e27', bulb27: 'a60', tubeExtra: 120, texDepth: 1.2, canopyColor: BLACK,
      ...stack(
        { shape: 'cilinder', D: 56, H: 40, v: 40, tex: 'ringen', texN: 5, color: BLACK },
        { shape: 'bol', D: 96, H: 80, v: 25, tex: 'plisse', texN: 110, color: TERRA },
        { shape: 'diabolo', D: 110, H: 80, n: 1, v: 40, tex: 'ribbels', texN: 60, color: SAND },
        { shape: 'tol', D: 110, H: 70, n: 1, v: 20, tex: 'plisse', texN: 120, color: TEAL },
        { shape: 'kap', kap: 'klok', D: 220, H: 130, v: 25, color: W },
      ),
    },
  },
];

const rnd = (a: number, b: number, step = 1) => Math.round((a + Math.random() * (b - a)) / step) * step;
const pick = <T,>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];
const SOLID_SHAPES = ['bol', 'kussen', 'cilinder', 'tol', 'diabolo', 'kegel', 'koepel', 'boog', 'trap', 'bloem', 'tandwiel', 'schijf', 'hals', 'ribring'];

function randomize(): Partial<Params> {
  const isPendant = Math.random() < 0.5;
  const palette = [...COLOR_OPTIONS.map((o) => o.value)].sort(() => Math.random() - 0.5).slice(0, 3);
  const n = rnd(2, isPendant ? 5 : 6);
  const slots: Parameters<typeof slot>[1][] = [];
  for (let i = 0; i < n; i++) {
    const shape = pick(SOLID_SHAPES);
    const flat = ['bloem', 'tandwiel', 'schijf', 'kussen', 'ribring'].includes(shape);
    slots.push({
      shape,
      D: shape === 'hals' ? rnd(22, 40) : rnd(60, 170),
      H: flat ? rnd(8, 30) : rnd(30, 90),
      v: rnd(0, 80),
      n: shape === 'bloem' ? rnd(5, 10) : shape === 'tandwiel' ? rnd(12, 28) : shape === 'ribring' ? rnd(16, 48) : rnd(1, 4),
      flip: Math.random() < 0.2,
      tex: Math.random() < 0.5 ? 'glad' : pick(['plisse', 'ribbels', 'ringen']),
      texN: rnd(40, 140),
      color: pick(palette),
    });
  }
  const hasKap = isPendant && Math.random() < 0.7;
  if (hasKap) {
    const kap = pick(KAP_OPTIONS.map((o) => o.value));
    const fl = kap === 'geribbeld';
    slots.push({ shape: 'kap', kap, D: rnd(160, 260), H: rnd(90, 170), v: fl ? rnd(20, 90) : rnd(0, 40), n: fl ? rnd(16, 40) : rnd(3, 6), tex: Math.random() < 0.5 ? 'glad' : 'plisse', texN: rnd(60, 160), color: W, scallop: fl && Math.random() < 0.4 ? rnd(8, 30) : 0 });
  }
  // sometimes a layered (moiré) shade
  const layered: Partial<Params> = { layers: '1', kl1Pat: 'segment' };
  if (hasKap && Math.random() < 0.4) {
    const pats = LAYER_PATTERNS.map((o) => o.value).filter((v) => v !== 'glad');
    const count = Math.random() < 0.75 ? 2 : 3;
    Object.assign(layered, { layers: String(count), layerGap: rnd(4, 10), shadeWall: 1 });
    for (let i = 1; i <= count; i++) {
      const pat = pick(pats);
      Object.assign(layered, {
        [`kl${i}Pat`]: pat, [`kl${i}N`]: pat === 'golfRond' ? rnd(3, 8) : rnd(16, 48), [`kl${i}Up`]: rnd(4, 10), [`kl${i}Depth`]: rnd(8, 20) / 10,
        [`kl${i}Twist`]: pick([0, 0, 45, -60, 90]), [`kl${i}Holes`]: HOLEABLE.has(pat) && Math.random() < 0.4, [`kl${i}Len`]: rnd(80, 100), [`kl${i}Color`]: W,
      });
    }
  }
  // sometimes a closed lamp (two shades screwed together)
  const closed = hasKap && layered.layers === '1' && Math.random() < 0.25;
  return {
    ...layered,
    closed,
    closedShape: Math.random() < 0.3 ? 'binnen' : 'spiegel',
    vent: pick(['verborgen', 'verborgen', 'gaatjes']),
    lampType: isPendant ? 'pendant' : 'table',
    socket: 'e27',
    bulb27: isPendant ? pick(['a60', 'g95', 'st64']) : pick(['g95', 'g125', 'g80']),
    baseShape: pick(BASE_SHAPES.map((o) => o.value)),
    baseD: rnd(140, 200),
    baseH: rnd(35, 60),
    baseColor: pick(palette),
    ...stack(...slots),
  };
}

export const lampTool: ToolDef = {
  id: 'lamp',
  name: 'Lampen',
  short: 'Lampen',
  icon: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.8.8 1 1.5 1 2.5h6c0-1 .2-1.7 1-2.5A6 6 0 0 0 12 3',
  description:
    'Stapelbare hang- en tafellampen: kies tot acht segmenten (bol, tol, kussen, bloem, tandwiel, ziggurat, kap, lamellen…) met plissé, ribbels of ringen, elk in een eigen kleur. Alles schroeft vast op een geprinte holle schroefbuis met een klik voor de fitting; holle sierdelen, dichte lampen en een pasproef. Of de oude manier met een draadbuis M10x1.',
  params,
  presets,
  randomize,
  build,
};
