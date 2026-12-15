import { Color, SRGBColorSpace } from 'three';
import { SVGLoader } from 'three/addons/loaders/SVGLoader.js';
import type { ShapeAsset, ShapePathAsset } from '../core/types';

type P = [number, number];

const area = (pts: P[]) => {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
};

/** The CSS `color` in effect on a node (what `currentColor` means there). */
function inheritedColor(node: Element | null | undefined): string | null {
  for (let n = node; n && n.nodeType === 1; n = n.parentNode as Element | null) {
    const own = (n as Element & { style?: CSSStyleDeclaration }).style?.color || n.getAttribute?.('color');
    if (own && !/^(currentcolor|inherit)$/i.test(own.trim())) return own.trim();
  }
  return null;
}

/** True when the node or one of its ancestors is not displayed. */
function hidden(node: Element | null | undefined): boolean {
  for (let n = node; n && n.nodeType === 1; n = n.parentNode as Element | null) {
    const display = (n as Element & { style?: CSSStyleDeclaration }).style?.display || n.getAttribute?.('display');
    if (display && display.trim() === 'none') return true;
  }
  return false;
}

/**
 * A paint value from an SVG (fill or stroke) as '#rrggbb', or null for no paint.
 * `currentColor` takes the inherited `color` (black when none is set); gradients
 * and patterns become grey, unknown names black.
 */
export function paintColor(value: string | undefined, node?: Element | null): string | null {
  if (value === undefined) return null;
  let v = value.trim();
  if (!v || /^(none|transparent)$/i.test(v)) return null;
  if (/^currentcolor$/i.test(v)) v = inheritedColor(node) ?? '#000000';
  if (/^url\(/i.test(v)) return '#808080';
  const c = new Color();
  c.r = -1;
  const warn = console.warn;
  console.warn = () => {};
  try {
    c.setStyle(v, SRGBColorSpace);
  } catch {
    c.r = -1;
  } finally {
    console.warn = warn;
  }
  if (c.r < 0) return '#000000';
  return `#${c.getHexString(SRGBColorSpace)}`;
}

/**
 * Outline polygons of a stroked line (all counter-clockwise, to be combined
 * with the non-zero fill rule): a quad per segment plus a disc per corner, so
 * joins and caps come out round.
 */
function strokeOutline(points: P[], closed: boolean, width: number): P[][] {
  const hw = width / 2;
  const out: P[][] = [];
  const pts = points.filter((p, i) => i === 0 || Math.hypot(p[0] - points[i - 1][0], p[1] - points[i - 1][1]) > 1e-9);
  if (closed && pts.length > 2 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1e-9) pts.pop();
  const n = pts.length;
  if (n < 2 || hw <= 0) return out;
  const disc = (c: P) => {
    const ring: P[] = [];
    for (let k = 0; k < 10; k++) {
      const a = (k / 10) * Math.PI * 2;
      ring.push([c[0] + hw * Math.cos(a), c[1] + hw * Math.sin(a)]);
    }
    return ring;
  };
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1e-9) continue;
    const nx = (-(b[1] - a[1]) / len) * hw;
    const ny = ((b[0] - a[0]) / len) * hw;
    const quad: P[] = [
      [a[0] - nx, a[1] - ny],
      [b[0] - nx, b[1] - ny],
      [b[0] + nx, b[1] + ny],
      [a[0] + nx, a[1] + ny],
    ];
    out.push(area(quad) > 0 ? quad : quad.reverse());
  }
  for (let i = 0; i < n; i++) out.push(disc(pts[i]));
  return out;
}

/**
 * Turn an SVG file into filled outline polygons: y up, outer contours CCW and
 * holes CW (so a non-zero fill rule gives the drawn shape), scaled to fit a
 * unit square centred on the origin.
 *
 * `polygons` holds every filled area in one colour, as before (strokes are only
 * used when the drawing has no fills). `paths` additionally keeps each filled
 * or stroked path with its colour, in paint order (later paths cover earlier
 * ones), for tools that work per colour. Both use the same scale and origin.
 */
export function svgToShape(text: string, name: string): ShapeAsset {
  const data = new SVGLoader().parse(text);
  const fills: P[][] = [];
  const paths: ShapePathAsset[] = [];
  const toP = (v: { x: number; y: number }): P => [v.x, -v.y];
  for (const path of data.paths) {
    const ud = path.userData as { node?: Element; style?: { fill?: string; fillOpacity?: number; opacity?: number; stroke?: string; strokeOpacity?: number; strokeWidth?: number; visibility?: string } } | undefined;
    const style = ud?.style ?? {};
    if (style.visibility === 'hidden' || hidden(ud?.node)) continue;
    const opacity = style.opacity ?? 1;
    const fill = (style.fillOpacity ?? 1) * opacity > 0.02 ? paintColor(style.fill ?? '#000', ud?.node) : null;
    if (fill) {
      const polys: P[][] = [];
      for (const shape of SVGLoader.createShapes(path)) {
        const { shape: outer, holes } = shape.extractPoints(12);
        const o = outer.map(toP);
        if (o.length >= 3 && Math.abs(area(o)) > 1e-9) polys.push(area(o) > 0 ? o : o.reverse());
        for (const h of holes) {
          const hp = h.map(toP);
          if (hp.length >= 3 && Math.abs(area(hp)) > 1e-9) polys.push(area(hp) < 0 ? hp : hp.reverse());
        }
      }
      if (polys.length) {
        fills.push(...polys);
        paths.push({ color: fill, polygons: polys });
      }
    }
    const stroke = (style.strokeOpacity ?? 1) * opacity > 0.02 ? paintColor(style.stroke, ud?.node) : null;
    const width = style.strokeWidth ?? 1;
    if (stroke && width > 0) {
      const polys: P[][] = [];
      for (const sp of path.subPaths) {
        const pts = sp.getPoints(12).map(toP);
        polys.push(...strokeOutline(pts, !!(sp as { autoClose?: boolean }).autoClose, width));
      }
      if (polys.length) paths.push({ color: stroke, polygons: polys, stroke: true });
    }
  }
  const strokesOnly = !fills.length;
  const raw = strokesOnly ? paths.flatMap((p) => p.polygons) : fills;
  if (!raw.length) throw new Error('Geen gevulde vormen gevonden in dit SVG-bestand. Gebruik vlakken met een vulkleur (geen losse lijnen).');
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const poly of raw)
    for (const [x, y] of poly) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  const w = maxX - minX;
  const h = maxY - minY;
  if (!(w > 0 && h > 0)) throw new Error('Dit SVG-bestand heeft geen vlak met afmetingen.');
  const s = 1 / Math.max(w, h);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const norm = (poly: P[]) => poly.map(([x, y]) => [(x - cx) * s, (y - cy) * s] as P);
  return { name, polygons: raw.map(norm), aspect: w / h, paths: paths.map((p) => ({ ...p, polygons: p.polygons.map(norm) })), origin: { cx, cy, scale: s } };
}
