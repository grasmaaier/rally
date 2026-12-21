import type { Manifold, ManifoldToplevel } from 'manifold-3d';
import type { Font } from 'opentype.js';

export type ParamValue = number | string | boolean;

/** An error with a message meant for the user (e.g. "the drawer is too small"). */
export class UserError extends Error {
  readonly user = true;
}
export type Params = Record<string, ParamValue>;

interface ParamBase {
  key: string;
  label: string;
  help?: string;
  /** Hide the control when this returns false. */
  show?: (p: Params) => boolean;
}

export interface NumberParam extends ParamBase {
  type: 'number';
  min: number;
  max: number;
  step?: number;
  default: number;
  unit?: string;
  /**
   * May this value shrink to make the design fit a smaller printer?
   * Default: millimetre sizes with a large range (see core/fit.ts); set false
   * for hardware and functional measures, true for e.g. a scale factor.
   */
  scale?: boolean;
}

export interface SelectParam extends ParamBase {
  type: 'select';
  options: { value: string; label: string }[];
  default: string;
}

export interface BoolParam extends ParamBase {
  type: 'bool';
  default: boolean;
}

/** Free text, e.g. custom numerals or a name on a clock face. */
export interface TextParam extends ParamBase {
  type: 'text';
  default: string;
  maxLength?: number;
  placeholder?: string;
}

/**
 * A file the user uploads. The value is an asset key ('upload:<id>') or ''
 * when nothing is chosen; the tool reads the asset through `ctx.assets`.
 */
export interface FileParam extends ParamBase {
  type: 'file';
  /** 'font' = TTF/OTF/WOFF, 'shape' = SVG outline, 'mesh' = STL/OBJ/3MF model. */
  asset: 'font' | 'shape' | 'mesh';
  accept: string;
  default: '';
}

export interface GroupHeader {
  type: 'group';
  label: string;
  show?: (p: Params) => boolean;
}

export type ParamDef = NumberParam | SelectParam | BoolParam | TextParam | FileParam | GroupHeader;

export interface Preset {
  name: string;
  values: Partial<Params>;
}

/** Multi-material units a printer can use (Bambu Lab AMS family). */
export interface AmsSupport {
  /** Units that can be connected, e.g. 'AMS lite', 'AMS 2 Pro', 'AMS HT'. */
  units: string[];
  /** Filament slots most buyers have: the combo kit (4), 0 without one. */
  typicalSlots: number;
  /** Most slots with every supported unit connected. */
  maxSlots: number;
  /** The standard combo uses the AMS lite (open, no drying; limits on CF and TPU). */
  lite: boolean;
  note?: string;
}

export interface PrinterProfile {
  id: string;
  name: string;
  /** Usable build volume in mm (for this nozzle mode). */
  x: number;
  y: number;
  z: number;
  /** Product series, used to group the printer selector. */
  series?: string;
  /** Number of nozzles used in this profile (2 = both nozzles of a dual-nozzle printer). */
  nozzles?: 1 | 2;
  /** Enclosed build chamber (needed for ABS/ASA/PC/PA). */
  enclosed?: boolean;
  ams?: AmsSupport;
  /** No longer manufactured (still in use, so still selectable). */
  discontinued?: boolean;
  /**
   * Plate centre used for the 3MF (mm, slicer bed coordinates) when it is not
   * the centre of the usable area, e.g. the area both nozzles reach.
   */
  center?: [number, number];
  note?: string;
}

/**
 * External data a build needs (fonts, uploaded outlines). Keys:
 * - fonts: 'bundled:<id>' (shipped Google Font), 'google:<family>:<weight>'
 *   (any Google Font, fetched from the Fontsource CDN) or 'upload:<id>'
 * - shapes: 'upload:<id>' (an uploaded SVG converted to polygons)
 * - meshes: 'upload:<id>' (an uploaded STL/OBJ/3MF converted to triangles)
 */
export type AssetRef = { kind: 'font' | 'shape' | 'mesh'; key: string };

/** One painted path of an uploaded SVG, in the same normalised coordinates as `ShapeAsset.polygons`. */
export interface ShapePathAsset {
  /** Paint colour as '#rrggbb'. */
  color: string;
  /** Filled outline (CCW outer / CW holes; a stroke as overlapping CCW pieces): use the non-zero fill rule. */
  polygons: [number, number][][];
  /** The outline of a stroked line rather than a filled area. */
  stroke?: boolean;
}

/** Outline polygons (y up, CCW outer / CW holes) normalised to fit a unit square around the origin. */
export interface ShapeAsset {
  name: string;
  polygons: [number, number][][];
  /** width / height of the original drawing */
  aspect: number;
  /**
   * Every filled or stroked path with its colour, in paint order (later paths
   * cover earlier ones). Absent in shapes uploaded before colours were kept:
   * treat those as one black layer made of `polygons`.
   */
  paths?: ShapePathAsset[];
  /**
   * How the drawing was normalised: original (y-up) coordinates = p / scale + (cx, cy).
   * Lets separate uploads from one artboard line up again.
   */
  origin?: { cx: number; cy: number; scale: number };
}

/** An uploaded 3D model: a triangle soup in millimetres (file units already applied when known). */
export interface MeshAsset {
  name: string;
  positions: Float32Array;
  indices: Uint32Array;
  /** True when the file stated its units (3MF); STL/OBJ are assumed to be in mm. */
  unitKnown: boolean;
  /** Set when the upload was simplified to stay within the triangle budget. */
  decimatedFrom?: number;
}

export interface AssetStore {
  /** Parsed font; throws a UserError when it was not loaded. */
  font(key: string): Font;
  shape(key: string): ShapeAsset;
  mesh(key: string): MeshAsset;
}

export interface BuildContext {
  M: ManifoldToplevel;
  printer: PrinterProfile;
  assets: AssetStore;
}

export interface MeshData {
  positions: Float32Array;
  indices: Uint32Array;
}

export interface PartOut {
  name: string;
  solid: Manifold;
  quantity?: number;
  color?: string;
  /**
   * Filament estimate: 'vase' = a solid model printed in spiral vase mode (one wall line),
   * 'thin' = the model is already what gets printed (a wall modelled at its line width).
   */
  estimate?: Estimate;
  /** Slicer settings this part needs (spiral vase, single-wall height ranges); written into the 3MF. */
  slicer?: SlicerHints;
  /** Suggested filament line id from src/core/filaments.ts (e.g. 'petg-translucent' for a lamp shade). */
  material?: string;
  /** What the part is for, so the filament choice can be checked (heat near a bulb, outdoors, flexible). */
  purpose?: PartPurpose;
  /**
   * Which design element the part belongs to, for click-to-select in the
   * designer (e.g. 'seg:3', 'layers', 'base', 'canopy', 'socket').
   */
  select?: string;
}

export type PartPurpose = 'lamp' | 'outdoor' | 'flexible';

export type Estimate = 'solid' | 'vase' | 'thin';

/** Height range (z from the bed, after placing the part) printed as one wall line. */
export interface WallRange {
  from: number;
  to: number;
  /** Line width of that wall (mm). */
  line: number;
}

export interface SlicerHints {
  /**
   * Print alone on a plate in spiral vase mode: `bottom` solid bottom layers of
   * 0.2 mm (0 = open ring), outer wall line width `line` (mm).
   */
  spiral?: { bottom: number; line: number };
  /** Normal print with these height ranges as a single wall (no infill, no top/bottom layers). */
  oneWall?: WallRange[];
}

/** Display-only items for the assembled view (wood boards, ghost outlines, placed parts). */
export type SceneItem =
  | {
      kind: 'box';
      size: [number, number, number];
      /** Position of the box minimum corner. */
      position: [number, number, number];
      color: string;
      material?: 'wood' | 'ghost' | 'solid';
      label?: string;
    }
  | {
      kind: 'part';
      part: number;
      /** Column-major 4x4 matrix mapping the part's original coordinates into the scene. */
      matrix: number[];
    }
  | {
      /**
       * A display-only object already in scene coordinates: 'ghost' = see-through
       * reference (e.g. an uploaded model), 'solid' = opaque (e.g. ink on paper).
       */
      kind: 'mesh';
      mesh: MeshData;
      color: string;
      material: 'ghost' | 'solid';
      label?: string;
    };

export type InfoBlock =
  | { kind: 'table'; title: string; headers: string[]; rows: (string | number)[][]; csv?: string }
  | { kind: 'kv'; title: string; rows: [string, string][] }
  | { kind: 'text'; title: string; text: string };

export interface BuildOutput {
  parts: PartOut[];
  scene?: SceneItem[];
  info?: InfoBlock[];
  tips?: string[];
  warnings?: string[];
  defaultView?: 'plate' | 'assembly';
}

export interface ToolDef {
  id: string;
  name: string;
  short: string;
  icon: string;
  description: string;
  params: ParamDef[];
  presets?: Preset[];
  randomize?: (p: Params) => Partial<Params>;
  /** Fonts/shapes this build needs; loaded before `build` runs. */
  assets?: (p: Params) => AssetRef[];
  build(p: Params, ctx: BuildContext): BuildOutput;
}

// ---- Data sent from the geometry engine to the UI ----

export interface PartResult {
  name: string;
  mesh: MeshData;
  quantity: number;
  color?: string;
  /** Bounding box size after placing the part on the bed. */
  size: [number, number, number];
  volume: number;
  /** Surface area in mm², used for the filament estimate. */
  area: number;
  estimate: Estimate;
  /** See PartOut.slicer (ranges already in bed coordinates). */
  slicer?: SlicerHints;
  triangles: number;
  material?: string;
  purpose?: PartPurpose;
  /** See PartOut.select. */
  select?: string;
}

export type SceneResult =
  | Extract<SceneItem, { kind: 'box' }>
  | Extract<SceneItem, { kind: 'mesh' }>
  | { kind: 'part'; part: number; matrix: number[] };

export interface BuildResult {
  parts: PartResult[];
  scene?: SceneResult[];
  info: InfoBlock[];
  tips: string[];
  warnings: string[];
  defaultView: 'plate' | 'assembly';
  ms: number;
}

/** Store used when a build needs no assets. */
export const NO_ASSETS: AssetStore = {
  font: (key) => {
    throw new UserError(`Lettertype niet geladen: ${key}`);
  },
  shape: (key) => {
    throw new UserError(`Vorm niet geladen: ${key}`);
  },
  mesh: (key) => {
    throw new UserError(`3D-model niet geladen: ${key}`);
  },
};

export function defaultsOf(defs: ParamDef[]): Params {
  const out: Params = {};
  for (const d of defs) if (d.type !== 'group') out[d.key] = d.default;
  return out;
}

export const num = (p: Params, k: string): number => Number(p[k]);
export const str = (p: Params, k: string): string => String(p[k]);
export const bool = (p: Params, k: string): boolean => p[k] === true || p[k] === 'true';
