// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { paintColor, svgToShape } from '../src/ui/svg';

const svg = (body: string, attrs = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" ${attrs}>${body}</svg>`;
const colors = (text: string) => svgToShape(text, 't.svg').paths!.map((p) => p.color);

describe('SVG-import met kleuren', () => {
  it('leest fill-attribuut, style, groepen en de standaardkleur', () => {
    const text = svg(`
      <rect width="10" height="10"/>
      <rect x="20" width="10" height="10" fill="red"/>
      <rect x="40" width="10" height="10" style="fill: #00ff00"/>
      <g fill="#0000ff"><circle cx="70" cy="5" r="5"/><g><rect x="80" width="10" height="10"/></g></g>
      <rect x="0" y="50" width="10" height="10" fill="rgb(255, 128, 0)"/>
      <rect x="20" y="50" width="10" height="10" fill="RebeccaPurple"/>`);
    expect(colors(text)).toEqual(['#000000', '#ff0000', '#00ff00', '#0000ff', '#0000ff', '#ff8000', '#663399']);
  });

  it('style gaat voor het attribuut, een klasse uit <style> telt mee', () => {
    const text = svg(`<style>.geel { fill: #ffcc00 }</style>
      <rect width="10" height="10" fill="red" style="fill:#123456"/>
      <rect x="20" width="10" height="10" class="geel"/>`);
    expect(colors(text)).toEqual(['#123456', '#ffcc00']);
  });

  it('currentColor neemt de geërfde color over, anders zwart', () => {
    const text = svg(`<g color="#ff00ff"><rect width="10" height="10" fill="currentColor"/></g>
      <rect x="20" width="10" height="10" fill="currentColor"/>
      <g style="color: teal"><rect x="40" width="10" height="10" fill="currentColor"/></g>`);
    expect(colors(text)).toEqual(['#ff00ff', '#000000', '#008080']);
  });

  it('slaat fill="none", onzichtbare en verborgen vormen over; lijnen krijgen hun lijnkleur', () => {
    const text = svg(`
      <rect width="10" height="10" fill="none" stroke="#ff0000" stroke-width="2"/>
      <rect x="20" width="10" height="10" fill-opacity="0"/>
      <rect x="40" width="10" height="10" style="display:none"/>
      <g visibility="hidden"><rect x="60" width="10" height="10"/></g>
      <rect x="80" width="10" height="10" fill="#00ff00"/>`);
    const shape = svgToShape(text, 't.svg');
    expect(shape.paths!.map((p) => [p.color, !!p.stroke])).toEqual([
      ['#ff0000', true],
      ['#00ff00', false],
    ]);
    // the plain outline (for the other tools) keeps only the filled areas, as before
    expect(shape.polygons.length).toBe(1);
  });

  it('kleuren en vormen delen dezelfde schaal; volgorde = schildervolgorde', () => {
    const text = svg(`<rect x="0" y="0" width="100" height="50" fill="#ff0000"/><rect x="25" y="0" width="50" height="50" fill="#0000ff"/>`);
    const shape = svgToShape(text, 't.svg');
    expect(shape.aspect).toBeCloseTo(2);
    const xs = (i: number) => shape.paths![i].polygons.flat().map((p) => p[0]);
    expect(Math.min(...xs(0))).toBeCloseTo(-0.5);
    expect(Math.max(...xs(0))).toBeCloseTo(0.5);
    expect(Math.min(...xs(1))).toBeCloseTo(-0.25);
    // y up: the top of the drawing (svg y = 0) has the largest y
    expect(Math.max(...shape.polygons.flat().map((p) => p[1]))).toBeCloseTo(0.25);
  });

  it('alleen lijnen: de lijnen worden de vorm', () => {
    const shape = svgToShape(svg(`<path d="M10 10 L90 90" stroke="black" stroke-width="10" fill="none"/>`), 't.svg');
    expect(shape.polygons.length).toBeGreaterThan(2);
    expect(shape.paths![0].stroke).toBe(true);
  });

  it('geen vormen: duidelijke fout', () => {
    expect(() => svgToShape(svg('<text>hoi</text>'), 't.svg')).toThrow(/Geen gevulde vormen/);
  });

  it('paintColor', () => {
    expect(paintColor('none')).toBeNull();
    expect(paintColor(undefined)).toBeNull();
    expect(paintColor('#abc')).toBe('#aabbcc');
    expect(paintColor('url(#grad)')).toBe('#808080');
    expect(paintColor('nietbestaand')).toBe('#000000');
  });
});

describe('meerkleurige SVG naar stempels', () => {
  it('één laag per vulkleur, wit spaart uit, in schildervolgorde', async () => {
    const { initManifold } = await import('../src/core/manifold');
    const { collect } = await import('../src/core/registry');
    const { buildArtwork } = await import('../src/geom/artwork');
    const { NO_ASSETS } = await import('../src/core/types');
    const M = await initManifold();
    const text = svg(`
      <rect width="100" height="100" fill="#ffffff"/>
      <g fill="#2a9d4b"><rect x="45" y="40" width="10" height="60"/></g>
      <circle cx="50" cy="35" r="30" style="fill:#e63971"/>
      <circle cx="50" cy="35" r="12" fill="currentColor" color="#f4c20d"/>
      <circle cx="50" cy="35" r="4" fill="white"/>`);
    const shape = svgToShape(text, 'bloem.svg');
    const assets = { ...NO_ASSETS, shape: () => shape };
    try {
      const art = buildArtwork(M, { design: 'svg', designFile: 'upload:x', size: 50, rotate: '0', text: '' }, assets, { multi: true });
      expect(art.layers.map((l) => l.color)).toEqual(['#2a9d4b', '#e63971', '#f4c20d']);
      // the pink disc knocks the top of the stem out; the white dot leaves a hole in the yellow heart
      const [stem, petals, heart] = art.layers.map((l) => l.cs.area());
      const s = 50 / 100;
      // (circles come in as polygons: allow 2%)
      const near = (a: number, b: number) => expect(Math.abs(a / b - 1)).toBeLessThan(0.02);
      near(stem, 10 * (100 - 64.6) * s * s);
      near(petals, Math.PI * (30 * 30 - 12 * 12) * s * s);
      near(heart, Math.PI * (12 * 12 - 4 * 4) * s * s);
    } finally {
      collect();
    }
  });
});
