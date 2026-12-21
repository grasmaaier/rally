/**
 * Side-view panel to draw the profile of a turned lamp part (shade or
 * segment): half a cross-section, radius against height, as the part stands
 * in the lamp. Freehand sketching (smoothed with the Gladheid slider),
 * clicking points (straight lines), dragging, inserting and deleting points,
 * and per corner: sharp, chamfered or filleted. Every change goes through the
 * host (undo step + rebuild); the profile lives in the parameter s{slot}Prof.
 */
import type { Params } from '../core/types';
import {
  MAX_POINTS, climb, decodeProfile, encodeProfile, normalize, profileCurve, profileFromRadius, profileProblem, smoothStroke,
  type Corner, type CornerKind, type Profile, type Vec,
} from '../geom/profile';
import { leanLimit, slopeOf } from '../geom/lathe';
import { BULBS, CORE_R, SOCKETS, bulbGlass, kapRadius, shapeRadius, usesProfile, type SegSpec } from '../tools/lampParts';
import { escapeHtml } from './controls';
import { kapTopR } from './handles';
import { icon } from './icons';
import { isPendant, slotKey } from './lampModel';

export interface ProfileHost {
  params(): Params;
  apply(next: Params, key: string | null, final: boolean): void;
  undo(): void;
  redo(): void;
  canUndo(): boolean;
  canRedo(): boolean;
  close(): void;
}

type Mode = 'vrij' | 'punten' | 'bewerk';

/** Shapes whose side profile can be drawn (round, turned bodies). */
const DRAWABLE = new Set(['bol', 'kussen', 'cilinder', 'tol', 'diabolo', 'kegel', 'koepel', 'boog', 'trap', 'schijf', 'eigen', 'kap']);
export const canDrawProfile = (shape: string, kap: string) => DRAWABLE.has(shape) && !(shape === 'kap' && kap === 'geribbeld');

const D_RANGE: [number, number] = [20, 310];
const H_RANGE: [number, number] = [4, 300];
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const f1 = (v: number) => (Math.round(v * 10) / 10).toString();

interface WorldPt {
  r: number;
  y: number;
  c?: Corner;
}


export class ProfileEditor {
  readonly el: HTMLElement;
  private svg: SVGSVGElement;
  private mode: Mode = 'vrij';
  private selected: number | null = null;
  /** Freehand source (canonical mm, ascending) for re-smoothing with the slider. */
  private source: Vec[] | null = null;
  private sourceKey = '';
  private live: Vec[] | null = null;
  private drag: { index: number; pointer: number; moved: boolean } | null = null;
  private msg = '';
  private msgTimer: number | undefined;
  private ro: ResizeObserver;
  private abort = new AbortController();
  /** Pixel transform: x = ox + r·s, y = oy - y·s. */
  private view = { ox: 0, oy: 0, s: 1, w: 0, h: 0 };
  private room: { r: number; h: number } | null = null;
  private base: { s: number; h: number; H: number } | null = null;
  /** Height of the part's bottom above the panel's base line (mm): drawn points stay where they were drawn. */
  private shift = 0;

  constructor(
    private host: ProfileHost,
    parent: HTMLElement,
    public slot: number,
  ) {
    this.el = document.createElement('div');
    this.el.className = 'profile-panel';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-label', 'Profiel tekenen');
    this.el.tabIndex = -1;
    this.el.innerHTML = `
      <div class="pp-head">
        <div class="pp-title"><b>Profiel tekenen</b><small></small></div>
        <button type="button" class="icon-sm" data-act="close" title="Sluiten" aria-label="Sluiten">${icon('close')}</button>
      </div>
      <div class="pp-tools">
        <div class="seg pp-modes" role="group" aria-label="Tekenwijze">
          <button type="button" data-mode="vrij" title="Teken met muis of vinger; het programma maakt het glad">Vrij tekenen</button>
          <button type="button" data-mode="punten" title="Klik punten: rechte lijnen ertussen">Punten</button>
          <button type="button" data-mode="bewerk" title="Sleep punten; klik op de lijn om een punt toe te voegen">Bewerken</button>
        </div>
        <span class="pp-spacer"></span>
        <button type="button" class="icon-sm" data-act="undo" title="Ongedaan maken" aria-label="Ongedaan maken">${icon('undo')}</button>
        <button type="button" class="icon-sm" data-act="redo" title="Opnieuw" aria-label="Opnieuw">${icon('redo')}</button>
      </div>
      <div class="pp-canvas"><svg class="pp-svg" role="img" aria-label="Zijaanzicht van het profiel"></svg></div>
      <div class="pp-hint" role="status"></div>
      <div class="pp-controls">
        <label class="pp-row pp-smooth"><span>Gladheid</span><input type="range" min="0" max="100" step="1" data-ctl="g" aria-label="Gladheid"><output></output></label>
        <div class="pp-corner" hidden>
          <div class="pp-row"><span>Hoek</span>
            <div class="seg pp-kinds" role="group" aria-label="Soort hoek">
              <button type="button" data-kind="glad" title="Vloeiend door dit punt">Glad</button>
              <button type="button" data-kind="k" title="Scherpe hoek">Scherp</button>
              <button type="button" data-kind="a" title="Afschuinen">Afschuinen</button>
              <button type="button" data-kind="f" title="Afronden">Afronden</button>
            </div>
          </div>
          <label class="pp-row pp-size"><span>Maat</span><input type="range" min="0.5" max="40" step="0.5" data-ctl="size" aria-label="Maat van de hoek"><output></output></label>
          <div class="pp-row pp-actions">
            <button type="button" class="ghost small" data-act="all">Op alle hoeken</button>
            <button type="button" class="ghost small" data-act="del">Punt verwijderen</button>
          </div>
        </div>
        <div class="pp-row pp-actions">
          <button type="button" class="ghost small" data-act="from">Vorm van nu</button>
          <button type="button" class="ghost small" data-act="clear">Wissen</button>
        </div>
      </div>`;
    parent.append(this.el);
    this.svg = this.el.querySelector<SVGSVGElement>('.pp-svg')!;
    const signal = this.abort.signal;
    this.el.addEventListener('click', (e) => this.onClick(e), { signal });
    this.el.addEventListener('input', (e) => this.onInput(e, false), { signal });
    this.el.addEventListener('change', (e) => this.onInput(e, true), { signal });
    this.svg.addEventListener('pointerdown', (e) => this.onDown(e), { signal });
    this.svg.addEventListener('pointermove', (e) => this.onMove(e), { signal });
    this.svg.addEventListener('pointerup', (e) => this.onUp(e), { signal });
    this.svg.addEventListener('pointercancel', (e) => this.onUp(e), { signal });
    this.svg.addEventListener('dblclick', (e) => this.onDouble(e), { signal });
    this.el.addEventListener('keydown', (e) => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && this.selected !== null && !(e.target instanceof HTMLInputElement)) {
        e.preventDefault();
        e.stopPropagation();
        this.deletePoint(this.selected);
      } else if (e.key === 'Escape') {
        e.stopPropagation();
        this.host.close();
      }
    }, { signal });
    this.ro = new ResizeObserver(() => this.render());
    this.ro.observe(this.el.querySelector('.pp-canvas')!);
    // start in point mode when the profile already has corners
    const prof = this.profile();
    if (prof && prof.pts.some((q, k) => k > 0 && k < prof.pts.length - 1 && q.c)) this.mode = 'bewerk';
    this.render();
  }

  destroy() {
    this.abort.abort();
    this.ro.disconnect();
    window.clearTimeout(this.msgTimer);
    this.el.remove();
  }

  /** Parameters changed (undo, another view): redraw. */
  refresh() {
    const p = this.host.params();
    const shape = String(p[slotKey(this.slot, 'Shape')]);
    if (!canDrawProfile(shape, String(p[slotKey(this.slot, 'Kap')]))) {
      this.host.close();
      return;
    }
    if (this.drag) return;
    this.render();
  }

  // -------------------------------------------------------------------------
  // Model

  private spec(): SegSpec & { mirrored: boolean; isKap: boolean } {
    const p = this.host.params();
    const k = (f: Parameters<typeof slotKey>[1]) => p[slotKey(this.slot, f)];
    const shape = String(k('Shape'));
    const kap = String(k('Kap'));
    const isKap = shape === 'kap';
    const flip = k('Flip') === true;
    return {
      slot: this.slot, shape, kap, D: clamp(Number(k('D')) || 100, 20, 400), H: clamp(Number(k('H')) || 40, 2, 400), v: clamp(Number(k('Var')) / 100 || 0, 0, 1),
      n: clamp(Math.round(Number(k('N')) || 1), 1, 48), flip, tex: 'glad', texN: 0, color: '', prof: usesProfile({ shape, kap }) ? String(k('Prof') ?? '') : '',
      // world orientation (as in handles.elementProfile): table-lamp shades open upward
      mirrored: isKap ? !isPendant(p) : flip && shape !== 'hals',
      isKap,
    };
  }

  private profile(): Profile | null {
    const s = this.spec();
    if (!usesProfile(s)) return null;
    try {
      const prof = decodeProfile(s.prof ?? '');
      if (prof && !profileProblem(prof.pts)) return prof;
    } catch {
      // a broken profile: start from the shape
    }
    return null;
  }

  /** Radius of the part as it is now (canonical z), for the faint outline and "Vorm van nu". */
  private radiusNow(): (z: number) => number {
    const s = this.spec();
    return s.isKap ? kapRadius(s, kapTopR(this.host.params())) : shapeRadius(s);
  }

  /** Current points in canonical mm (ascending z). */
  private pointsMm(): WorldPt[] {
    const s = this.spec();
    const prof = this.profile();
    const pts = prof ? prof.pts : profileFromRadius(this.radiusNow(), s.H, 9);
    const R = s.D / 2;
    return normalize(pts).pts.map((q) => ({ r: q.r * R, y: q.z * s.H, ...(q.c ? { c: q.c } : {}) }));
  }

  private toWorld(y: number) {
    const s = this.spec();
    return s.mirrored ? s.H - y : y;
  }

  private smoothing(): number {
    return this.profile()?.g ?? 40;
  }

  /**
   * Store points (canonical mm, any order): sorted by height, scaled into a
   * profile, D and H follow the drawing. Returns false (with a message) when
   * the profile cannot be turned.
   */
  private commit(pts: WorldPt[], final: boolean, g = this.smoothing()): boolean {
    if (pts.length < 2) return false;
    const sorted = pts.map((q, k) => ({ q, k })).sort((a, b) => a.q.y - b.q.y || a.k - b.k).map((x) => x.q);
    // (a corner on an end does nothing, but is kept: a clicked end stays sharp when points are added after it)
    const clean = sorted.slice(0, MAX_POINTS);
    const s = this.spec();
    const minR = s.isKap ? 1 : CORE_R;
    const { pts: norm, R, H } = normalize(clean.map((q) => ({ r: Math.max(0, q.r), z: q.y, ...(q.c ? { c: q.c } : {}) })));
    if (H < H_RANGE[0]) {
      this.say('Te plat: teken het profiel over de hoogte van het onderdeel.');
      return false;
    }
    if (2 * R < D_RANGE[0] || R < minR) {
      this.say('Te smal: het profiel moet verder van de hartlijn liggen.');
      return false;
    }
    const bad = profileProblem(norm);
    if (bad) {
      this.say(bad);
      return false;
    }
    // keep the drawing where it is on screen: move the base line with the new bottom
    const ys = clean.map((q) => q.y);
    const nextShift = this.shift + (s.mirrored ? s.H - Math.max(...ys) : Math.min(...ys));
    const p = this.host.params();
    const next: Params = { ...p };
    if (s.isKap) next[slotKey(this.slot, 'Kap')] = 'eigen';
    else next[slotKey(this.slot, 'Shape')] = 'eigen';
    next[slotKey(this.slot, 'Prof')] = encodeProfile({ g, pts: norm });
    const D = clamp(Math.round(2 * R), D_RANGE[0], D_RANGE[1]);
    const Hh = clamp(Math.round(H), H_RANGE[0], H_RANGE[1]);
    if (D !== Math.round(2 * R) || Hh !== Math.round(H)) this.say(`Begrensd tot Ø${D} × ${Hh} mm (het bereik van het onderdeel).`);
    next[slotKey(this.slot, 'D')] = D;
    next[slotKey(this.slot, 'H')] = Hh;
    this.shift = nextShift;
    this.host.apply(next, slotKey(this.slot, 'Prof'), final);
    return true;
  }

  // -------------------------------------------------------------------------
  // Drawing

  private say(m: string) {
    this.msg = m;
    window.clearTimeout(this.msgTimer);
    const hint = this.el.querySelector<HTMLElement>('.pp-hint');
    if (hint) {
      hint.textContent = m || this.defaultHint();
      hint.classList.toggle('is-msg', !!m);
    }
    if (m) this.msgTimer = window.setTimeout(() => this.say(''), 7000);
  }

  private defaultHint() {
    switch (this.mode) {
      case 'vrij':
        return 'Teken de buitenkant van onder naar boven (of andersom). Met Gladheid maak je de lijn strakker of losser.';
      case 'punten':
        return 'Klik punten: er komen rechte lijnen tussen. Klik een punt om de hoek af te schuinen of af te ronden; sleep om te verplaatsen.';
      default:
        return 'Sleep punten. Klik op de lijn om een punt toe te voegen, dubbelklik of Delete om er een te verwijderen.';
    }
  }

  private layout() {
    const box = this.svg.getBoundingClientRect();
    const w = Math.max(80, box.width);
    const h = Math.max(80, box.height);
    const s = this.spec();
    const pts = this.pointsMm();
    const maxR = Math.max(s.D / 2, ...pts.map((q) => q.r), 30);
    // the scale stays put while drawing (clicked points must not jump); it only grows when the part outgrows it
    const want = { r: maxR * 1.25 + 10, h: (s.H + Math.max(0, this.shift)) * 1.25 + 24 };
    if (!this.room || want.r > this.room.r * 1.02 || want.h > this.room.h * 1.02 || want.r < this.room.r * 0.4 || want.h < this.room.h * 0.4) this.room = want;
    const room = this.room;
    const pad = 28;
    const sc = Math.min((w - pad - 16) / room.r, (h - 2 * pad) / room.h);
    if (!this.base || Math.abs(this.base.s - sc) > 1e-9 || this.base.h !== h) this.base = { s: sc, h, H: s.H };
    this.view = { ox: pad, oy: h - pad - ((h - 2 * pad) - this.base.H * sc) / 2, s: sc, w, h };
    // the part slid out of view (drawn far down or up): start a fresh base line
    const bottom = this.view.oy - this.shift * sc;
    const topPx = bottom - s.H * sc;
    if (!this.live && !this.drag && (bottom > h - 4 || topPx < 4)) {
      this.shift = 0;
      this.view.oy = h - pad - ((h - 2 * pad) - s.H * sc) / 2;
      this.base = { s: sc, h, H: s.H };
    }
    this.svg.setAttribute('viewBox', `0 0 ${f1(w)} ${f1(h)}`);
  }

  private px(r: number, yWorld: number): Vec {
    return [this.view.ox + r * this.view.s, this.view.oy - (yWorld + this.shift) * this.view.s];
  }

  /** Pointer → canonical mm. */
  private mm(e: PointerEvent | MouseEvent): Vec {
    const box = this.svg.getBoundingClientRect();
    const x = e.clientX - box.left;
    const y = e.clientY - box.top;
    const r = (x - this.view.ox) / this.view.s;
    const yw = (this.view.oy - y) / this.view.s - this.shift;
    return [Math.max(0, r), this.toWorld(yw)];
  }

  private render() {
    if (!this.el.isConnected) return;
    this.layout();
    const s = this.spec();
    const p = this.host.params();
    const { s: sc, w, h } = this.view;
    const parts: string[] = [];
    // grid: 10 mm, every 50 mm stronger
    const step = sc * 10 < 6 ? 50 : 10;
    const rMax = (w - this.view.ox) / sc;
    const yMin = -(h - this.view.oy) / sc - this.shift;
    const yMax = this.view.oy / sc - this.shift;
    for (let r = 0; r <= rMax; r += step) {
      const [x] = this.px(r, 0);
      parts.push(`<line class="${r % 50 === 0 ? 'g2' : 'g1'}" x1="${f1(x)}" y1="0" x2="${f1(x)}" y2="${f1(h)}"/>`);
    }
    for (let y = Math.ceil(yMin / step) * step; y <= yMax; y += step) {
      const [, yy] = this.px(0, y);
      parts.push(`<line class="${y % 50 === 0 ? 'g2' : 'g1'}" x1="0" y1="${f1(yy)}" x2="${f1(w)}" y2="${f1(yy)}"/>`);
    }
    // axis (hartlijn)
    const [ax] = this.px(0, 0);
    parts.push(`<line class="axis" x1="${f1(ax)}" y1="0" x2="${f1(ax)}" y2="${f1(h)}"/><text class="lbl" x="${f1(ax + 4)}" y="14">hartlijn</text>`);
    // guides: socket, bulb, top radius (kap) or the tube core (segments)
    parts.push(this.guides(s, p));
    // the part as it is now (faint, mirrored to the left too)
    const now = this.radiusNow();
    const ghost: string[] = [];
    for (let k = 0; k <= 60; k++) {
      const z = (s.H * k) / 60;
      ghost.push(this.px(now(z), this.toWorld(z)).map(f1).join(' '));
    }
    parts.push(`<polyline class="ghost" points="${ghost.join(' ')}"/>`);
    // the profile curve
    const pts = this.pointsMm();
    const curve = this.curveOf(pts);
    if (curve.length > 1) {
      const line = curve.map(([r, y]) => this.px(r, this.toWorld(y)).map(f1).join(' ')).join(' ');
      // closed silhouette: to the axis at both ends
      const a = this.px(0, this.toWorld(curve[0][1]));
      const b = this.px(0, this.toWorld(curve[curve.length - 1][1]));
      parts.push(`<polygon class="fill" points="${a.map(f1).join(' ')} ${line} ${b.map(f1).join(' ')}"/>`);
      parts.push(`<polyline class="curve" points="${line}"/>`);
    }
    parts.push(this.printedZones(curve, s, p));
    if (this.live && this.live.length > 1) parts.push(`<polyline class="live" points="${this.live.map(([r, y]) => this.px(r, this.toWorld(y)).map(f1).join(' ')).join(' ')}"/>`);
    // dimensions
    const top = Math.max(...curve.map((q) => this.toWorld(q[1])), s.H);
    const [dx, dy] = this.px(s.D / 2, top);
    parts.push(`<text class="dim" x="${f1(dx)}" y="${f1(dy - 8)}" text-anchor="end">Ø${Math.round(s.D)}</text>`);
    const [hx, hy] = this.px(Math.max(s.D / 2, ...pts.map((q) => q.r)) + 6 / sc, s.H / 2);
    parts.push(`<text class="dim" x="${f1(Math.min(hx + 6, w - 52))}" y="${f1(hy)}">H ${Math.round(s.H)}</text>`);
    // points
    pts.forEach((q, k) => {
      const [x, y] = this.px(q.r, this.toWorld(q.y));
      const sel = k === this.selected ? ' is-sel' : '';
      const end = k === 0 || k === pts.length - 1;
      if (q.c && !end) {
        const tag = q.c.kind === 'a' ? `◢ ${f1(q.c.size)}` : q.c.kind === 'f' ? `◠ ${f1(q.c.size)}` : '';
        parts.push(`<rect class="pt corner${sel}" data-i="${k}" x="${f1(x - 5)}" y="${f1(y - 5)}" width="10" height="10"/>`);
        if (tag) parts.push(`<text class="ctag" x="${f1(x + 9)}" y="${f1(y - 7)}">${tag}</text>`);
      } else parts.push(`<circle class="pt${end ? ' end' : ''}${sel}" data-i="${k}" cx="${f1(x)}" cy="${f1(y)}" r="${this.mode === 'vrij' && !end ? 3 : 5}"/>`);
    });
    this.svg.innerHTML = parts.join('');
    this.renderChrome();
  }

  /**
   * Where the drawn curve hangs over more than Max. overhang, the build cuts
   * a cone at that angle that runs smoothly into the shape (the same
   * `leanLimit` as the build): drawn dashed, with the angle.
   */
  private printedZones(curve: Vec[], s: ReturnType<ProfileEditor['spec']>, p: Params): string {
    if (curve.length < 2) return '';
    if (s.isKap && String(p[slotKey(this.slot, 'Split')] ?? 'druppel') === 'support') return '';
    const deg = clamp(Number(p.maxOverhang) || 45, 45, 60);
    const y0 = curve[0][1];
    const y1 = curve[curve.length - 1][1];
    if (y1 - y0 < 1) return '';
    const n = Math.min(1200, Math.ceil((y1 - y0) / 0.5));
    const ys = Array.from({ length: n + 1 }, (_, k) => y0 + ((y1 - y0) * k) / n);
    let j = 0;
    const rs = ys.map((y) => {
      while (j < curve.length - 2 && curve[j + 1][1] < y) j++;
      const [ra, ya] = curve[j];
      const [rb, yb] = curve[j + 1];
      return yb > ya ? ra + ((rb - ra) * (y - ya)) / (yb - ya) : Math.max(ra, rb);
    });
    const lim = leanLimit(rs, ys, slopeOf(deg), { both: true, blend: clamp(0.03 * (y1 - y0), 1.5, 5) });
    const out: string[] = [];
    let k = 0;
    while (k <= n) {
      if (rs[k] - lim[k] < 0.3) {
        k++;
        continue;
      }
      let e = k;
      while (e < n && rs[e + 1] - lim[e + 1] >= 0.05) e++;
      let a = k;
      while (a > 0 && rs[a - 1] - lim[a - 1] >= 0.05) a--;
      const line = lim.slice(a, e + 1).map((r, i) => this.px(r, this.toWorld(ys[a + i])).map(f1).join(' ')).join(' ');
      out.push(`<polyline class="printed" points="${line}"/>`);
      const m = (a + e) >> 1;
      const [x, y] = this.px(lim[m], this.toWorld(ys[m]));
      out.push(`<text class="plbl" x="${f1(Math.min(x + 6, this.view.w - 70))}" y="${f1(y + 4)}">${deg}° geprint</text>`);
      k = e + 1;
    }
    return out.join('');
  }

  private curveOf(pts: WorldPt[]): Vec[] {
    if (pts.length < 2) return pts.map((q) => [q.r, q.y]);
    const s = this.spec();
    const { pts: norm, R, H } = normalize(pts.map((q) => ({ r: q.r, z: q.y, ...(q.c ? { c: q.c } : {}) })));
    const y0 = Math.min(...pts.map((q) => q.y));
    try {
      return profileCurve(norm, R, H).map(([r, y]) => [Math.max(s.isKap ? 0 : Math.min(CORE_R, R), r), y + y0]);
    } catch {
      return pts.map((q) => [q.r, q.y]);
    }
  }

  private guides(s: ReturnType<ProfileEditor['spec']>, p: Params): string {
    const out: string[] = [];
    if (!s.isKap) {
      // the tube through the stack
      const [x] = this.px(CORE_R, 0);
      out.push(`<rect class="guide" x="${f1(this.view.ox)}" y="0" width="${f1(x - this.view.ox)}" height="${f1(this.view.h)}"/><text class="lbl" x="${f1(x + 3)}" y="${f1(this.view.h - 6)}">buis / kern Ø${2 * CORE_R}</text>`);
      return out.join('');
    }
    const sock = SOCKETS[String(p.socket)] ?? SOCKETS.e27;
    const key = p.socket === 'e14' ? String(p.bulb14) : p.socket === 'g9' ? 'g9' : String(p.bulb27);
    const bulb = BULBS[key] ?? BULBS.a60;
    const glass = bulbGlass(bulb, sock);
    const ceil = 3;
    // pendant: the socket hangs from the ceiling at the top; table lamp: it stands on the floor of the bowl
    const dir = s.mirrored ? 1 : -1;
    const face = s.mirrored ? ceil : s.H - ceil;
    const mouth = face + dir * sock.h;
    const [x0] = this.px(0, 0);
    const [x1, ya] = this.px(sock.d / 2, face);
    const [, yb] = this.px(0, mouth);
    out.push(`<rect class="socket" x="${f1(x0)}" y="${f1(Math.min(ya, yb))}" width="${f1(x1 - x0)}" height="${f1(Math.abs(yb - ya))}"/>`);
    out.push(`<text class="lbl" x="${f1(x1 + 4)}" y="${f1((ya + yb) / 2)}">fitting ${escapeHtml(sock.label)}</text>`);
    const bulbPts: string[] = [];
    for (let k = 0; k <= 40; k++) {
      const t = (glass.length * k) / 40;
      bulbPts.push(this.px(glass.r(t), mouth + dir * t).map(f1).join(' '));
    }
    out.push(`<polyline class="bulb" points="${this.px(0, mouth).map(f1).join(' ')} ${bulbPts.join(' ')} ${this.px(0, mouth + dir * glass.length).map(f1).join(' ')}"/>`);
    const [bx, by] = this.px(bulb.d / 2, mouth + dir * Math.max(0, glass.length - bulb.d / 2));
    out.push(`<text class="lbl" x="${f1(bx + 4)}" y="${f1(by)}">lamp Ø${bulb.d}</text>`);
    // smallest radius at the top (room for the socket)
    const topR = kapTopR(p);
    const [tx] = this.px(topR, 0);
    const [, t0] = this.px(0, s.mirrored ? 0 : s.H);
    const [, t1] = this.px(0, s.mirrored ? Math.min(s.H, 25) : Math.max(0, s.H - 25));
    out.push(`<line class="topr" x1="${f1(tx)}" y1="${f1(t0)}" x2="${f1(tx)}" y2="${f1(t1)}"/><text class="lbl" x="${f1(tx + 4)}" y="${f1((t0 + t1) / 2)}">min. Ø${Math.round(2 * topR)}</text>`);
    return out.join('');
  }

  private renderChrome() {
    const s = this.spec();
    const sub = this.el.querySelector('.pp-title small')!;
    sub.textContent = `Segment ${this.slot} · ${s.isKap ? 'kap' : 'segment'} · ${s.mirrored ? 'zoals hij staat (rand boven)' : 'zoals hij hangt'}`;
    for (const b of this.el.querySelectorAll<HTMLButtonElement>('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === this.mode));
    this.el.querySelector<HTMLButtonElement>('[data-act="undo"]')!.disabled = !this.host.canUndo();
    this.el.querySelector<HTMLButtonElement>('[data-act="redo"]')!.disabled = !this.host.canRedo();
    const g = this.el.querySelector<HTMLInputElement>('[data-ctl="g"]')!;
    if (document.activeElement !== g) g.value = String(this.smoothing());
    g.nextElementSibling!.textContent = `${g.value}%`;
    const pts = this.pointsMm();
    const smooth = pts.slice(1, -1).some((q) => !q.c) || !!this.source;
    g.disabled = !smooth;
    g.closest('label')!.title = smooth ? '' : 'Gladheid werkt op een vrij getekende lijn';
    const hint = this.el.querySelector<HTMLElement>('.pp-hint')!;
    if (!this.msg) hint.textContent = this.defaultHint();
    const box = this.el.querySelector<HTMLElement>('.pp-corner')!;
    const i = this.selected;
    const interior = i !== null && i > 0 && i < pts.length - 1;
    box.hidden = i === null || i >= pts.length;
    if (!box.hidden) {
      const c = interior ? pts[i!].c : undefined;
      const kind = c ? c.kind : 'glad';
      for (const b of box.querySelectorAll<HTMLButtonElement>('[data-kind]')) {
        b.setAttribute('aria-pressed', String(b.dataset.kind === kind));
        b.disabled = !interior;
      }
      const size = box.querySelector<HTMLInputElement>('[data-ctl="size"]')!;
      const sizeRow = box.querySelector<HTMLElement>('.pp-size')!;
      sizeRow.hidden = !(c && (c.kind === 'a' || c.kind === 'f'));
      if (c && document.activeElement !== size) size.value = String(c.size || 5);
      size.nextElementSibling!.textContent = `${size.value} mm`;
      box.querySelector<HTMLButtonElement>('[data-act="all"]')!.disabled = !c || c.kind === 'k';
      box.querySelector<HTMLButtonElement>('[data-act="del"]')!.disabled = pts.length <= 2;
    }
  }

  // -------------------------------------------------------------------------
  // Events

  private onClick(e: MouseEvent) {
    const t = e.target as HTMLElement;
    const mode = t.closest<HTMLButtonElement>('[data-mode]');
    if (mode) {
      this.mode = mode.dataset.mode as Mode;
      this.say('');
      this.render();
      return;
    }
    const kind = t.closest<HTMLButtonElement>('[data-kind]');
    if (kind && this.selected !== null) {
      this.setCorner(this.selected, kind.dataset.kind as CornerKind | 'glad');
      return;
    }
    const act = t.closest<HTMLButtonElement>('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'close') this.host.close();
    else if (act === 'undo') this.host.undo();
    else if (act === 'redo') this.host.redo();
    else if (act === 'del' && this.selected !== null) this.deletePoint(this.selected);
    else if (act === 'all') this.allCorners();
    else if (act === 'from') {
      const s = this.spec();
      const pts = profileFromRadius(this.radiusNow(), s.H, this.mode === 'vrij' ? 9 : 7, this.mode !== 'vrij');
      this.source = null;
      this.selected = null;
      this.commit(pts.map((q) => ({ r: (q.r * s.D) / 2, y: q.z * s.H, ...(q.c ? { c: q.c } : {}) })), true);
    } else if (act === 'clear') {
      this.source = null;
      this.selected = null;
      this.mode = this.mode === 'bewerk' ? 'punten' : this.mode;
      this.clearing = true;
      this.say(this.mode === 'vrij' ? 'Teken een nieuwe lijn.' : 'Klik het eerste punt.');
      this.render();
    }
  }

  /** "Wissen": the next stroke or clicks start a new profile. */
  private clearing = false;
  private pending: WorldPt[] = [];

  private onInput(e: Event, final: boolean) {
    const t = e.target as HTMLInputElement;
    const out = t.nextElementSibling;
    if (t.dataset.ctl === 'g') {
      if (out) out.textContent = `${t.value}%`;
      this.resmooth(Number(t.value), final);
    } else if (t.dataset.ctl === 'size' && this.selected !== null) {
      if (out) out.textContent = `${t.value} mm`;
      const pts = this.pointsMm();
      const c = pts[this.selected]?.c;
      if (!c) return;
      pts[this.selected] = { ...pts[this.selected], c: { kind: c.kind, size: Number(t.value) } };
      this.commit(pts, final);
    }
  }

  /** Re-fit the freehand source (or the current curve) with another smoothing. */
  private resmooth(g: number, final: boolean) {
    const s = this.spec();
    const key = s.prof ?? '';
    if (!this.source || (this.sourceKey !== key && !this.sourceKey.startsWith('own:'))) {
      // no stroke of this session: smooth the current curve
      this.source = this.curveOf(this.pointsMm());
    }
    const pts = smoothStroke(this.source, g);
    this.selected = null;
    if (this.commit(pts.map((q) => ({ r: q.r, y: q.z })), final, g)) this.sourceKey = `own:${this.slot}`;
  }

  private hitPoint(e: PointerEvent | MouseEvent): number | null {
    const box = this.svg.getBoundingClientRect();
    const x = e.clientX - box.left;
    const y = e.clientY - box.top;
    const pts = this.pointsMm();
    const tol = (e as PointerEvent).pointerType === 'touch' ? 18 : 10;
    let best: number | null = null;
    let bd = tol;
    pts.forEach((q, k) => {
      const [px, py] = this.px(q.r, this.toWorld(q.y));
      const d = Math.hypot(px - x, py - y);
      if (d < bd) {
        bd = d;
        best = k;
      }
    });
    return best;
  }

  /** Where on the curve (index of the point after it) a press lands, or null. */
  private hitCurve(e: PointerEvent | MouseEvent): { at: number; r: number; y: number } | null {
    const box = this.svg.getBoundingClientRect();
    const x = e.clientX - box.left;
    const y = e.clientY - box.top;
    const pts = this.pointsMm();
    const tol = (e as PointerEvent).pointerType === 'touch' ? 16 : 9;
    const [r, yc] = this.mm(e);
    for (let k = 0; k < pts.length - 1; k++) {
      const seg = this.curveOf([pts[k], pts[k + 1]]);
      for (const q of seg) {
        const [px, py] = this.px(q[0], this.toWorld(q[1]));
        if (Math.hypot(px - x, py - y) < tol) return { at: k + 1, r, y: yc };
      }
    }
    return null;
  }

  private onDown(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    this.el.focus({ preventScroll: true });
    this.svg.setPointerCapture(e.pointerId);
    const hit = this.mode === 'vrij' ? null : this.hitPoint(e);
    if (hit !== null) {
      this.selected = hit;
      this.drag = { index: hit, pointer: e.pointerId, moved: false };
      this.render();
      return;
    }
    if (this.mode === 'vrij') {
      this.live = [this.mm(e)];
      this.selected = null;
      this.render();
      return;
    }
    if (this.mode === 'punten') {
      const [r, y] = this.mm(e);
      if (this.clearing) {
        this.pending = [...this.pending, { r, y, c: { kind: 'k', size: 0 } }];
        if (this.pending.length >= 2) {
          const ok = this.commit(this.pending, true);
          if (ok) {
            this.clearing = false;
            this.pending = [];
          }
        } else this.renderPending();
        return;
      }
      const pts = this.pointsMm();
      pts.push({ r, y, c: { kind: 'k', size: 0 } });
      this.selected = null;
      this.commit(pts, true);
      return;
    }
    // edit mode: insert on the curve, else deselect
    const c = this.hitCurve(e);
    if (c) {
      const pts = this.pointsMm();
      const nb = pts[c.at - 1].c && pts[c.at]?.c;
      pts.splice(c.at, 0, { r: c.r, y: clamp(c.y, pts[c.at - 1].y, pts[c.at].y), ...(nb ? { c: { kind: 'k' as const, size: 0 } } : {}) });
      this.selected = c.at;
      this.commit(pts, true);
      this.drag = { index: c.at, pointer: e.pointerId, moved: false };
      return;
    }
    this.selected = null;
    this.render();
  }

  private renderPending() {
    this.render();
    const parts = this.pending.map((q) => {
      const [x, y] = this.px(q.r, this.toWorld(q.y));
      return `<rect class="pt corner is-sel" x="${f1(x - 5)}" y="${f1(y - 5)}" width="10" height="10"/>`;
    });
    this.svg.insertAdjacentHTML('beforeend', parts.join(''));
  }

  private onMove(e: PointerEvent) {
    if (this.live) {
      const q = this.mm(e);
      const last = this.live[this.live.length - 1];
      if (Math.hypot(q[0] - last[0], q[1] - last[1]) * this.view.s >= 2) {
        this.live.push(q);
        const poly = this.svg.querySelector('.live');
        const pts = this.live.map(([r, y]) => this.px(r, this.toWorld(y)).map(f1).join(' ')).join(' ');
        if (poly) poly.setAttribute('points', pts);
        else this.svg.insertAdjacentHTML('beforeend', `<polyline class="live" points="${pts}"/>`);
      }
      return;
    }
    if (!this.drag || e.pointerId !== this.drag.pointer) return;
    const pts = this.pointsMm();
    const k = this.drag.index;
    if (k >= pts.length) return;
    const [r, y] = this.mm(e);
    // stay between the neighbours: one radius per height
    const lo = k > 0 ? pts[k - 1].y : -Infinity;
    const hi = k < pts.length - 1 ? pts[k + 1].y : Infinity;
    pts[k] = { ...pts[k], r, y: clamp(y, lo, hi) };
    this.drag.moved = true;
    this.commit(pts, false);
  }

  private onUp(e: PointerEvent) {
    if (this.svg.hasPointerCapture(e.pointerId)) this.svg.releasePointerCapture(e.pointerId);
    if (this.live) {
      const stroke = this.live;
      this.live = null;
      if (e.type === 'pointerup') this.finishStroke(stroke);
      else this.render();
      return;
    }
    if (this.drag && e.pointerId === this.drag.pointer) {
      const moved = this.drag.moved;
      this.drag = null;
      if (moved) this.commit(this.pointsMm(), true);
      else this.render();
    }
  }

  private onDouble(e: MouseEvent) {
    if (this.mode === 'vrij') return;
    const hit = this.hitPoint(e);
    if (hit !== null) this.deletePoint(hit);
  }

  private finishStroke(stroke: Vec[]) {
    if (stroke.length < 3) {
      this.render();
      return;
    }
    // drawn top-down: turn it around
    let pts = stroke[0][1] > stroke[stroke.length - 1][1] ? [...stroke].reverse() : stroke;
    const fixed = climb(pts.map(([r, z]) => ({ r, z })));
    pts = fixed.pts.map((q) => [q.r, q.z]);
    this.source = pts;
    this.clearing = false;
    this.selected = null;
    const g = Number(this.el.querySelector<HTMLInputElement>('[data-ctl="g"]')!.value);
    const fit = smoothStroke(pts, g);
    if (this.commit(fit.map((q) => ({ r: q.r, y: q.z })), true, g)) {
      this.sourceKey = `own:${this.slot}`;
      if (fixed.repaired) this.say('Een stuk dat terugliep is rechtgetrokken: een draaivorm heeft op elke hoogte maar één straal.');
    }
  }

  private setCorner(i: number, kind: CornerKind | 'glad') {
    const pts = this.pointsMm();
    if (i <= 0 || i >= pts.length - 1) return;
    const size = Number(this.el.querySelector<HTMLInputElement>('[data-ctl="size"]')!.value) || 5;
    pts[i] = kind === 'glad' ? { r: pts[i].r, y: pts[i].y } : { ...pts[i], c: { kind, size: kind === 'k' ? 0 : size } };
    this.commit(pts, true);
  }

  private allCorners() {
    const pts = this.pointsMm();
    const i = this.selected;
    const c = i !== null ? pts[i]?.c : undefined;
    if (!c) return;
    let n = 0;
    for (let k = 1; k < pts.length - 1; k++) {
      if (!pts[k].c) continue;
      pts[k] = { ...pts[k], c: { ...c } };
      n++;
    }
    if (this.commit(pts, true)) this.say(`${n} ${n === 1 ? 'hoek' : 'hoeken'} ${c.kind === 'a' ? 'afgeschuind' : 'afgerond'} (${f1(c.size)} mm).`);
  }

  private deletePoint(i: number) {
    const pts = this.pointsMm();
    if (pts.length <= 2) {
      this.say('Een profiel heeft minstens twee punten.');
      return;
    }
    pts.splice(i, 1);
    this.selected = null;
    this.commit(pts, true);
  }
}
