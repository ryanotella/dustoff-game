// Particle-cell sprites. Every vehicle/building is a grid of cells that can
// be chipped away. Steel objects are capped (semi-destructible): only a
// fraction of cells can ever go missing, the rest just scorch.
import { hash2 } from './util.js';
import { RES } from './res.js';

// Upscale palette-index art. r=2 uses Scale2x (EPX): diagonal steps and curves
// become smooth instead of staircased blocks; other factors use nearest.
function upscale(src, w, h, r) {
  const cw = w * r, out = new Uint8Array(cw * h * r);
  const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : src[y * w + x]);
  if (r !== 2) {
    for (let y = 0; y < h * r; y++) for (let x = 0; x < cw; x++) out[y * cw + x] = src[Math.floor(y / r) * w + Math.floor(x / r)];
    return out;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const P = at(x, y), U = at(x, y + 1), D = at(x, y - 1), L = at(x - 1, y), R = at(x + 1, y); // y+1 is up
    out[(2 * y + 1) * cw + 2 * x] = L === U && L !== D && U !== R ? U : P;
    out[(2 * y + 1) * cw + 2 * x + 1] = U === R && U !== L && R !== D ? R : P;
    out[2 * y * cw + 2 * x] = D === L && D !== R && L !== U ? L : P;
    out[2 * y * cw + 2 * x + 1] = R === D && R !== U && D !== L ? D : P;
  }
  return out;
}

// Painter for fine-resolution detail passes. Coordinates are fine cells
// (x right, y up from the bottom); A(v) converts art units to fine cells.
class Fine {
  constructor(cells, cw, ch, r) { this.c = cells; this.cw = cw; this.ch = ch; this.r = r; }
  A(v) { return Math.round(v * this.r); }
  get(x, y) { return x < 0 || y < 0 || x >= this.cw || y >= this.ch ? 0 : this.c[y * this.cw + x]; }
  set(x, y, v, only) {
    if (x < 0 || y < 0 || x >= this.cw || y >= this.ch) return;
    const i = y * this.cw + x;
    if (only === undefined || (Array.isArray(only) ? only.includes(this.c[i]) : this.c[i] === only)) this.c[i] = v;
  }
  rect(x0, y0, x1, y1, v, only) { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) this.set(x, y, v, only); }
  disc(cx, cy, rad, v, only) {
    for (let y = Math.floor(cy - rad); y <= cy + rad; y++) for (let x = Math.floor(cx - rad); x <= cx + rad; x++) {
      if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= rad * rad) this.set(x, y, v, only);
    }
  }
}

// Cells are stored at RES per art unit (art drawn at 1 cell per unit and
// upsampled), but the public API is in art units: w/h are the sprite's size in
// world units, local coords are art units. cw/ch are cell dimensions; indices
// (removeNear/removeIndices/restore*) are cell indices.
const BRICK_SPAN = 6; // art units brick can bridge off a supporting wall

export class SpriteMask {
  constructor(w, h, cells, palette, opts = {}) {
    const r = RES;
    this.r = r; this.w = w; this.h = h; this.cw = w * r; this.ch = h * r;
    if (r > 1 && !opts.native) cells = upscale(cells, w, h, r);
    if (r > 1 && opts.detail) opts.detail(new Fine(cells, this.cw, this.ch, r));
    this.cells = cells;            // Uint8Array, palette index (0 = empty)
    this.orig = cells.slice();
    this.palette = palette;        // index -> [r,g,b] 0..1
    this.material = opts.material || 'steel';
    this.maxRemove = opts.maxRemove ?? 0.25;
    this.total = cells.reduce((n, c) => n + (c ? 1 : 0), 0);
    this.removed = 0;
    this.scorch = new Uint8Array(this.cw * this.ch);
    this.pixels = new Uint8Array(this.cw * this.ch * 4);
    this.tex = null;
    this.dirty = true;
    this.seed = opts.seed || 7;
    this.edges = null;
    this.removedList = [];
    this.buildLevel = 1;           // rows above buildLevel*h are not built yet (hidden; the bottom row is the pad)
  }

  // Art drawn directly at fine resolution (RES cells per unit)
  static fromFineArt(rows, map, palette, opts) {
    const ch = rows.length, cw = Math.max(...rows.map((r) => r.length));
    const cells = new Uint8Array(cw * ch);
    for (let r = 0; r < ch; r++) for (let x = 0; x < cw; x++) cells[(ch - 1 - r) * cw + x] = map[rows[r][x] || '.'] || 0;
    return new SpriteMask(cw / RES, ch / RES, cells, palette, { ...opts, native: true });
  }

  static fromArt(rows, map, palette, opts) {
    const h = rows.length;
    const w = Math.max(...rows.map((r) => r.length));
    const cells = new Uint8Array(w * h);
    for (let r = 0; r < h; r++) {
      const row = rows[r];
      for (let x = 0; x < w; x++) {
        const ch = row[x] || '.';
        const idx = map[ch] || 0;
        cells[(h - 1 - r) * w + x] = idx; // art row 0 is the top; cell y=0 is the bottom
      }
    }
    return new SpriteMask(w, h, cells, palette, opts);
  }

  rebuild() {
    const { cw, ch, cells, pixels, palette, scorch, r } = this;
    const built = Math.max(r, Math.round(this.buildLevel * ch));
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const i = y * cw + x, c = cells[i], p = i * 4;
        if (!c || y >= built) { pixels[p + 3] = 0; continue; }
        const col = palette[c];
        const n = 0.88 + hash2(x, y, this.seed) * 0.2;
        let s = 1 - scorch[i] / 255 * 0.7;
        if (r > 1) { // fine cells: bevel lit from above, including the rims of damage holes
          if (y + 1 >= ch || !cells[i + cw]) s *= 1.18;
          else if (y === 0 || !cells[i - cw]) s *= 0.8;
          if (x === 0 || x + 1 >= cw || !cells[i - 1] || !cells[i + 1]) s *= 0.92;
        }
        pixels[p] = Math.min(255, col[0] * n * s * 255);
        pixels[p + 1] = Math.min(255, col[1] * n * s * 255);
        pixels[p + 2] = Math.min(255, col[2] * n * s * 255);
        pixels[p + 3] = 255;
      }
    }
    this.dirty = true;
  }

  // Set build progress (0..1); rebuilds only when a visible row changes.
  setBuild(bl) {
    const changed = Math.round(bl * this.ch) !== Math.round(this.buildLevel * this.ch);
    this.buildLevel = bl;
    if (changed) this.rebuild();
  }

  texture(renderer) {
    if (!this.tex) { this.rebuild(); this.tex = renderer.createTexRGBA(this.cw, this.ch, this.pixels); this.dirty = false; }
    else if (this.dirty) { renderer.updateTexRGBA(this.tex, this.cw, this.ch, this.pixels); this.dirty = false; }
    return this.tex;
  }

  solidAt(lx, ly) {
    lx = Math.floor(lx * this.r); ly = Math.floor(ly * this.r);
    if (lx < 0 || ly < 0 || lx >= this.cw || ly >= this.ch) return false;
    return this.cells[ly * this.cw + lx] !== 0;
  }

  // Art-unit centre of a cell index
  cellPos(i) { return [(i % this.cw + 0.5) / this.r, (Math.floor(i / this.cw) + 0.5) / this.r]; }

  // Cell indices inside an art-unit rectangle [x0,x1) x [y0,y1)
  indicesInRect(x0, y0, x1, y1) {
    const out = [], r = this.r;
    for (let y = y0 * r; y < y1 * r; y++) for (let x = x0 * r; x < x1 * r; x++) out.push(y * this.cw + x);
    return out;
  }

  // Remove cells near a local point (art units). Returns removed cell indices.
  removeNear(lx, ly, rad, rnd = Math.random, force = 1) {
    const out = [], r = this.r, cw = this.cw;
    const cap = Math.floor(this.total * this.maxRemove);
    const x0 = Math.floor((lx - rad - 1.5) * r), x1 = Math.ceil((lx + rad + 1.5) * r);
    const y0 = Math.floor((ly - rad - 1.5) * r), y1 = Math.ceil((ly + rad + 1.5) * r);
    for (let y = Math.max(0, y0); y <= Math.min(this.ch - 1, y1); y++) {
      for (let x = Math.max(0, x0); x <= Math.min(cw - 1, x1); x++) {
        const i = y * cw + x;
        const d = Math.hypot((x + 0.5) / r - lx, (y + 0.5) / r - ly);
        if (d > rad + 1.5) continue;
        if (this.cells[i]) this.scorch[i] = Math.min(255, this.scorch[i] + 60 * force);
        if (d > rad || !this.cells[i] || this.removed >= cap) continue;
        if (rnd() < 0.75 * force) {
          this.cells[i] = 0; this.removed++; out.push(i); this.removedList.push(i);
        }
      }
    }
    this.rebuild();
    return out;
  }

  removeIndices(list) {
    for (const i of list) if (this.cells[i]) { this.cells[i] = 0; this.removed++; this.removedList.push(i); }
    this.rebuild();
  }

  // Restore about n art cells' worth (n * r^2 cells)
  restoreSome(n) {
    const back = [];
    n *= this.r * this.r;
    while (n-- > 0 && this.removedList.length) {
      const i = this.removedList.pop();
      if (!this.cells[i] && this.orig[i]) { this.cells[i] = this.orig[i]; this.removed--; back.push(i); }
    }
    for (let i = 0; i < this.scorch.length; i++) if (this.scorch[i]) this.scorch[i] = Math.max(0, this.scorch[i] - 8);
    this.rebuild();
    return back;
  }

  restoreIndices(list) {
    for (const i of list) if (!this.cells[i] && this.orig[i]) { this.cells[i] = this.orig[i]; this.removed--; }
    this.rebuild();
  }

  // Grounded sprites (buildings, tanks): unsupported cells fall away. Steel
  // only needs to stay connected (4-way) to the bottom rows; brick also needs
  // support (_support: spans of at most BRICK_SPAN units off a wall). Only
  // cells held in the original art count, so windows, doors and deliberate
  // separate bits keep their shape. Returns the dropped indices.
  dropFloating() {
    const { cells } = this;
    if (!this.anchored) this.anchored = this._held(this.orig);
    const live = this._held(cells), out = [];
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] && !live[i] && this.anchored[i]) { cells[i] = 0; this.removed++; this.removedList.push(i); out.push(i); }
    }
    if (out.length) this.rebuild();
    return out;
  }
  _held(src) { return this.material === 'brick' ? this._support(src) : this._reach(src); }
  // Row by row from the bottom: a cell stands on a standing cell below it, or
  // within BRICK_SPAN units along its row of one that does (lintels, short
  // overhangs). Dangling strands and long unsupported roof spans don't.
  _support(src) {
    const { cw, ch, r } = this, held = new Uint8Array(src.length), span = BRICK_SPAN * r;
    for (let x = 0; x < cw; x++) if (src[x]) held[x] = 1;
    const dist = new Float32Array(cw);
    for (let y = 1; y < ch; y++) {
      const row = y * cw, below = row - cw;
      let d = Infinity;
      for (let x = 0; x < cw; x++) { // distance to the nearest supported column in the same run, left pass
        if (!src[row + x]) { d = Infinity; dist[x] = Infinity; continue; }
        d = held[below + x] ? 0 : d + 1; dist[x] = d;
      }
      d = Infinity;
      for (let x = cw - 1; x >= 0; x--) { // right pass
        if (!src[row + x]) { d = Infinity; continue; }
        d = held[below + x] ? 0 : d + 1;
        if (Math.min(d, dist[x]) <= span) held[row + x] = 1;
      }
    }
    return held;
  }
  _reach(src) {
    const { cw, r } = this, n = src.length, seen = new Uint8Array(n), stack = [];
    for (let i = 0; i < Math.min(n, cw * r); i++) if (src[i]) { seen[i] = 1; stack.push(i); }
    while (stack.length) {
      const i = stack.pop(), x = i % cw;
      if (x > 0 && src[i - 1] && !seen[i - 1]) { seen[i - 1] = 1; stack.push(i - 1); }
      if (x < cw - 1 && src[i + 1] && !seen[i + 1]) { seen[i + 1] = 1; stack.push(i + 1); }
      if (i >= cw && src[i - cw] && !seen[i - cw]) { seen[i - cw] = 1; stack.push(i - cw); }
      if (i + cw < n && src[i + cw] && !seen[i + cw]) { seen[i + cw] = 1; stack.push(i + cw); }
    }
    return seen;
  }

  reset() {
    this.cells.set(this.orig); this.removed = 0; this.scorch.fill(0); this.removedList.length = 0; this.rebuild();
  }

  // Outline cells of the original shape, for collision: flat [lx, ly, index,
  // low] with art-unit centres; low = in the bottom two art rows (skids).
  edgeCells() {
    if (this.edges) return this.edges;
    const { cw, ch, orig, r } = this;
    const e = [];
    const at = (x, y) => x >= 0 && y >= 0 && x < cw && y < ch && orig[y * cw + x];
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      if (!orig[y * cw + x]) continue;
      if (!at(x - 1, y) || !at(x + 1, y) || !at(x, y - 1) || !at(x, y + 1)) e.push((x + 0.5) / r, (y + 0.5) / r, y * cw + x, y < 2 * r ? 1 : 0);
    }
    this.edges = e;
    return e;
  }

  cellColor(i) {
    const c = this.palette[this.orig[i]] || [0.5, 0.5, 0.5];
    return c;
  }
}

// ---------------------------------------------------------------- palettes
const STEEL_D = [0.2, 0.22, 0.21], STEEL_M = [0.42, 0.45, 0.43], GLASS = [0.45, 0.72, 0.82];
const BLACK = [0.1, 0.1, 0.11];

export const PLAYER_COLORS = [
  [0.36, 0.43, 0.27], // olive
  [0.24, 0.38, 0.58], // blue
  [0.62, 0.28, 0.24], // red
  [0.5, 0.36, 0.6],   // purple
  [0.68, 0.56, 0.24], // amber
  [0.25, 0.55, 0.52], // teal
];

const HELI_ART = [
  '......................dd................',
  '...................ddbbbdd..............',
  '...............ddbbbbbbbbbbbdd..........',
  'd............dbbbbbbbbbbbbbbbbbggd......',
  'db..........doooooooooooooooooogggd.....',
  'dbb.........ooooooooooooooooooogggggd...',
  'dbodddddddddoooooowoooooooooooooggggggd.',
  'dbooooooooooooooooooooooooooooooooooooood',
  '.dOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOd',
  '......dddddddddOOOOOOOOOOOOOOOOOOOOOOdd.',
  '..............ddOOOOOOOOOOOOOOOOOOddkkkkk',
  '...............k....k........k....k.....',
  '............kkkkkkkkkkkkkkkkkkkkkkkkkk..',
];

export function makeHeliMask(colorIndex = 0) {
  const body = PLAYER_COLORS[colorIndex % PLAYER_COLORS.length];
  const dark = body.map((v) => v * 0.68);
  const palette = [null, STEEL_D, STEEL_M, body, dark, GLASS, BLACK, [0.85, 0.85, 0.8],
    [0.78, 0.92, 0.97], body.map((v) => Math.min(1, v * 1.35)), [0.75, 0.2, 0.18]];
  return SpriteMask.fromArt(HELI_ART, { d: 1, b: 2, o: 3, O: 4, g: 5, k: 6, w: 7 }, palette,
    { material: 'steel', maxRemove: 0.22, seed: 11 + colorIndex, detail: heliDetail });
}

// Fine detail (half-size cells). Art units: x right, y up from the skids.
function heliDetail(f) {
  const A = (v) => f.A(v);
  // skids half as thick, struts one fine cell wide, toe of the skid curled up
  for (let x = A(12); x < A(38); x++) f.set(x, 1, 0, 6);
  for (const sx of [15, 20, 29, 34]) { f.set(A(sx), 1, 6); f.rect(A(sx) + 1, A(1), A(sx + 1), A(2), 0, 6); }
  f.set(A(38), 1, 6); f.set(A(38), 2, 6);
  // cockpit: centre frame and a glare streak
  f.rect(A(34), A(5), A(34) + 1, A(10), 1, 5);
  for (let k = 0; k < 7; k++) { f.set(A(31) + k, A(9) - k, 8, 5); f.set(A(31) + k + 1, A(9) - k, 8, 5); }
  // panel lines and a rivet row along the lower fuselage
  for (const px of [12, 27]) { f.rect(A(px), A(5), A(px) + 1, A(9), 4, 3); f.rect(A(px), A(2), A(px) + 1, A(5), 1, 4); }
  for (let x = A(10); x < A(38); x += 4) f.set(x, A(4) + 1, 9, 4);
  // cabin door outline (where the open door is drawn)
  for (let x = A(20); x < A(24); x++) { f.set(x, A(2.5), 1, [3, 4]); f.set(x, A(6.5) - 1, 1, [3, 4]); }
  for (let y = A(2.5); y < A(6.5); y++) { f.set(A(20), y, 1, [3, 4]); f.set(A(24) - 1, y, 1, [3, 4]); }
  // roundel and engine exhaust grille
  f.disc(A(18), A(6.5), 1.8, 7, [1, 3, 4, 7]); f.disc(A(18), A(6.5), 0.9, 10, 7);
  for (let x = A(20); x < A(27); x += 2) f.set(x, A(11) + 1, 6, [1, 2]);
}

const TANK_ART = [
  '.........dddddd.........',
  '........dttttttd........',
  '......ddttttttttdd......',
  '..ddTTTTTTTTTTTTTTTTdd..',
  '.dTTTTTTTTTTTTTTTTTTTTd.',
  'dTTTTTTTTTTTTTTTTTTTTTTd',
  'dkkkkkkkkkkkkkkkkkkkkkkd',
  'kkwkkwkkwkkwkkwkkwkkwkkk',
  '.kkwkkwkkwkkwkkwkkwkkwk.',
  '..kkkkkkkkkkkkkkkkkkkk..',
];
export function makeTankMask(seed) {
  const palette = [null, [0.25, 0.22, 0.16], [0.62, 0.54, 0.36], [0.5, 0.43, 0.28], BLACK, [0.38, 0.38, 0.36],
    [0.2, 0.2, 0.19], [0.2, 0.19, 0.17]];
  return SpriteMask.fromArt(TANK_ART, { d: 1, t: 2, T: 3, k: 4, w: 5 }, palette, { material: 'steel', maxRemove: 0.3, seed, detail: tankDetail });
}
function tankDetail(f) {
  const A = (v) => f.A(v);
  // round road wheels with hubs instead of a checker of wheel cells
  f.rect(0, 0, f.cw, A(3), 4, 5);
  for (let i = 0; i < 7; i++) { const cx = A(3 + i * 3); f.disc(cx, A(1.5), 2.6, 5, 4); f.rect(cx - 1, A(1.5) - 1, cx + 1, A(1.5) + 1, 6, 5); }
  // track treads along the bottom run and the top of the track
  for (let x = 0; x < f.cw; x += 2) { f.set(x, 0, 7, 4); f.set(x, A(3) + 1, 7, 4); }
  // hull panel seams, turret vision slit and hatch lid
  for (const px of [8, 16]) f.rect(A(px), A(4), A(px) + 1, A(7), 1, 3);
  f.rect(A(15), A(7) + 1, A(17), A(7) + 2, 4, 2);
  f.rect(A(10), A(10) - 1, A(13), A(10), 2, 1);
}

const DRONE_ART = [
  'kkkkkk....kkkkkk',
  '...d........d...',
  '...dddddddddd...',
  '.ddTTTTTTTTTTdd.',
  '..dTTrrTTTTTTd..',
  '....ddkkkkdd....',
];
export function makeDroneMask(seed) {
  const palette = [null, STEEL_D, [0.45, 0.42, 0.4], BLACK, [0.9, 0.2, 0.15], [1, 0.55, 0.4], [0.3, 0.5, 0.62]];
  return SpriteMask.fromArt(DRONE_ART, { d: 1, T: 2, k: 3, r: 4 }, palette, { material: 'steel', maxRemove: 0.3, seed, detail: droneDetail });
}
function droneDetail(f) {
  const A = (v) => f.A(v);
  f.rect(0, A(5), f.cw, A(5) + 1, 0, 3);                       // thin rotor blades
  for (const mx of [3, 12]) f.rect(A(mx) + 1, A(4), A(mx + 1), A(5), 0, 1); // thin masts
  f.rect(A(5) + 1, A(1), A(6) + 1, A(2), 5, 4);               // hot centre of the red light
  f.rect(A(7), 0, A(9), 1, 6, 3);                               // camera lens
}

export function makeHatchMask(seed) {
  const rows = ['dmmmmmmmmmmd', 'dkmkmkmkmkmd'];
  const palette = [null, STEEL_D, [0.5, 0.5, 0.46], BLACK, [0.64, 0.64, 0.6]];
  return SpriteMask.fromArt(rows, { d: 1, m: 2, k: 3 }, palette, { material: 'steel', maxRemove: 0.15, seed, detail: (f) => {
    for (let y = 0; y < f.ch; y++) for (let x = 0; x < f.cw; x++) if ((x + 2 * y) % 4 === 0) f.set(x, y, 4, 2); // tread plate
  } });
}

// Brick prison, generated procedurally at the cell resolution (half-size
// cells get thin mortar, thinner bars, sills, door planks and roof courses).
// Brick is masonry: it crumbles like dirt.
export function makePrisonMask(seed) {
  const w = 48, h = 26, r = RES, cw = w * r, ch = h * r;
  const cells = new Uint8Array(cw * ch);
  // palette: 1 brick A, 2 brick B, 3 mortar, 4 bars, 5 window dark, 6 door, 7 roof,
  // 8 roof course, 9 stone sill, 10 door plank seam, 11 handle
  const palette = [null, [0.55, 0.3, 0.22], [0.48, 0.26, 0.2], [0.62, 0.58, 0.5], [0.3, 0.3, 0.32], [0.08, 0.07, 0.07], [0.35, 0.33, 0.3], [0.3, 0.27, 0.25],
    [0.36, 0.33, 0.3], [0.7, 0.66, 0.58], [0.27, 0.25, 0.23], [0.72, 0.64, 0.3]];
  const windows = [5, 14, 30, 41];
  for (let fy = 0; fy < ch; fy++) {
    for (let fx = 0; fx < cw; fx++) {
      const x = Math.floor(fx / r), y = Math.floor(fy / r);
      let c;
      if (y >= h - 3) {
        c = (x >= 1 && x < w - 1) || y === h - 3 ? 7 : 0;
        if (r > 1 && c && fy % 2 === 1 && y > h - 3) c = 8;
      } else {
        const row = Math.floor(y / 2), off = (row % 2) * 3;
        const mortar = fy % (2 * r) === 2 * r - 1 || (fx + off * r) % (6 * r) === 0;
        c = mortar ? 3 : hash2(Math.floor((x + off) / 6), row, seed) < 0.5 ? 1 : 2;
        for (const wx of windows) {
          if (x >= wx && x < wx + 4 && y >= 11 && y < 18) c = r === 1 ? (x % 2 === 0 ? 4 : 5) : (fx % 3 === 0 ? 4 : 5);
          if (r > 1 && fy === 11 * r - 1 && fx >= wx * r - 1 && fx < (wx + 4) * r + 1) c = 9;
        }
        if (x >= 21 && x < 27 && y < 10) {
          c = (fx === 21 * r || fx === 27 * r - 1 || fy === 10 * r - 1) ? 1 : 6;
          if (r > 1 && c === 6 && (fx - 21 * r) % 3 === 0) c = 10;
          if (r > 1 && fx === 25 * r && fy === 5 * r) c = 11;
        }
      }
      cells[fy * cw + fx] = c;
    }
  }
  return new SpriteMask(w, h, cells, palette, { material: 'brick', maxRemove: 0.55, seed, native: true });
}

// Base artillery: sandbagged concrete emplacement with a turret drum. The
// barrel is drawn separately so it can traverse.
const GUN_ART = [
  '.....dddddd.....',
  '....dTTTTTTd....',
  '...dTTTTTTTTd...',
  '...dTTrTTTTTd...',
  '..ddddddddddd...',
  '.ssSssSssSssSs..',
  'sSssSssSssSssSs.',
  'cccccccccccccccc',
];
export function makeGunMask(seed) {
  const palette = [null, STEEL_D, [0.42, 0.46, 0.4], [0.85, 0.75, 0.2], [0.62, 0.56, 0.4], [0.55, 0.49, 0.34], [0.58, 0.58, 0.55],
    [0.56, 0.62, 0.54], [0.46, 0.46, 0.43]];
  return SpriteMask.fromArt(GUN_ART, { d: 1, T: 2, r: 3, s: 4, S: 5, c: 6 }, palette, { material: 'steel', maxRemove: 0.35, seed, detail: (f) => {
    const A = (v) => f.A(v);
    // sandbags: individual bags (seams, staggered per course) with a shaded underside
    for (const [y, off] of [[1, 0], [2, 3]]) {
      f.rect(0, A(y), f.cw, A(y + 1), 4, 5);
      for (let x = off; x < f.cw; x += 6) f.rect(x, A(y), x + 1, A(y + 1), 5, 4);
      f.rect(0, A(y), f.cw, A(y) + 1, 5, 4);
    }
    for (let x = 4; x < f.cw; x += 8) f.rect(x, 0, x + 1, A(1), 8, 6);   // pad joints
    for (let x = A(4) + 2; x < A(12); x += 3) f.set(x, A(5) + 1, 7, 2);  // drum rivets
  } });
}

export function makeHangarMask() {
  const w = 34, h = 22, r = RES, cw = w * r, ch = h * r;
  const cells = new Uint8Array(cw * ch);
  const palette = [null, [0.48, 0.5, 0.47], [0.38, 0.4, 0.38], [0.15, 0.16, 0.15], [0.85, 0.82, 0.3], [0.7, 0.2, 0.18], [0.24, 0.25, 0.24]];
  for (let fy = 0; fy < ch; fy++) for (let fx = 0; fx < cw; fx++) {
    const cx = (fx + 0.5) / r - w / 2, y = Math.floor(fy / r);
    const arch = Math.sqrt(Math.max(0, 1 - (cx / (w / 2)) ** 2)) * (h - 2) + 2;
    if (fy / r > arch) continue;
    let c = fx % 3 === 0 ? 2 : 1;                                   // corrugation
    if (Math.abs(cx) < 7 && y < 12) c = r > 1 && fy >= 9 * r && fy % 2 === 0 ? 6 : 3; // doorway (roller door slats)
    if ((r === 1 ? y === 15 : fy === 15 * r) && Math.abs(cx) < 10) c = 4;          // stripe
    if (Math.abs(cx) < 2 && y >= 17 && y <= 19) c = 5;              // red cross mark
    if (Math.abs(cx) < 4 && y === 18) c = 5;
    cells[fy * cw + fx] = c;
  }
  return new SpriteMask(w, h, cells, palette, { material: 'steel', maxRemove: 0, seed: 3, native: true });
}

// Civilians: 3x7 cells, frames: 0 stand, 1 walk, 2 wave
const CIV_FRAMES = [
  ['.h.', '.s.', 'sss', 's.s', '.p.', 'p.p', 'p.p'],
  ['.h.', '.s.', 'sss', '.s.', '.p.', '.p.', 'p.p'],
  ['shs', 's.s', '.s.', '.s.', '.p.', 'p.p', 'p.p'],
];
export const CIV_SHIRTS = [[0.92, 0.9, 0.85], [0.85, 0.75, 0.25], [0.3, 0.6, 0.85], [0.8, 0.4, 0.5]];
// Same three poses drawn at half-size cells: head, arms, hands, legs, shoes.
const CIV_FRAMES_FINE = [
  ['..hh..', '.hhhh.', '..hh..', '.ssss.', 'ssssss', 's.ss.s', 's.ss.s', 'h.ss.h', '..ss..', '.pppp.', '.p..p.', '.p..p.', '.p..p.', 'bb..bb'],
  ['..hh..', '.hhhh.', '..hh..', '.ssss.', '.ssss.', '.ssss.', 's.ss..', 'h.ss.s', '..ss.h', '.pppp.', 'pp..p.', 'p....p', 'p....p', 'b....b'],
  ['h.hh.h', 'shhhhs', 's.hh.s', '.ssss.', '..ss..', '..ss..', '..ss..', '..ss..', '..ss..', '.pppp.', '.p..p.', '.p..p.', '.p..p.', 'bb..bb'],
];
export function makeCivMasks() {
  return CIV_SHIRTS.map((shirt, i) => {
    const pal = [null, [0.88, 0.7, 0.55], shirt, [0.22, 0.24, 0.35], [0.15, 0.13, 0.12]], opts = { seed: 50 + i, maxRemove: 0 };
    return RES === 2
      ? CIV_FRAMES_FINE.map((f) => SpriteMask.fromFineArt(f, { h: 1, s: 2, p: 3, b: 4 }, pal, opts))
      : CIV_FRAMES.map((f) => SpriteMask.fromArt(f, { h: 1, s: 2, p: 3 }, pal, opts));
  });
}
