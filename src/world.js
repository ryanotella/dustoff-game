// Infinite, chunked, destructible particle terrain. Each cell holds one
// material id; chunks are generated deterministically from (seed, chunk index)
// and edits are replayable so multiplayer clients converge.
import { RES } from './res.js';
import { hash1, hash2, noise2, fbm1, fbm2, rng, clamp, lerp, smoothstep } from './util.js';

export const CW = 128;          // chunk width in cells
export const WH = 256;          // world height in cells
export const BASE_EVERY = 8;    // difficulty unit (chunks per difficulty step) and minimap scale
export const BASE_FIRST = 4;    // chunks from home to base 1
// Each further gap between bases is this many chunks longer, per terrain.
// Rolling (the menu default) spreads them slowly so new pilots have bases to
// fall back on: gaps 4, 5, 6, ...; hilly keeps 4, 6, 8, ...
export const BASE_GROW = { classic: 1, hilly: 2 };
const PRISON_W = 48;
const PRISON_GAP = 100; // min clear ground between prisons in neighbouring chunks: room to fly in and hit what sits between
const prisonChance = (dist) => 0.55 + Math.min(0.25, dist * 0.03);

// Base n (either side) sits at chunk sign(n) * (4n + g n(n-1)/2), g = grow.
const baseChunkG = (i, g) => {
  const n = Math.abs(i);
  return Math.sign(i) * (BASE_FIRST * n + g * n * (n - 1) / 2);
};
// Index n >= 0 with baseChunk(n) closest below or at c (c >= 0, in chunks).
function baseNear(c, g) {
  const a = g / 2, b = BASE_FIRST - g / 2;
  let n = Math.max(0, Math.floor((-b + Math.sqrt(b * b + 4 * a * c)) / (2 * a)));
  while (baseChunkG(n + 1, g) <= c) n++;
  while (n > 0 && baseChunkG(n, g) > c) n--;
  return n;
}

// Base layout along its flat [x0, x1] (88 wide): the 34-wide hangar sits at one
// end (side -1 left, +1 right), the concrete pad and its markings run to the
// other, the flag stands at the pad's far end.
function baseLayout(f) {
  const l = f.side < 0;
  f.door = l ? f.x0 + 18 : f.x1 - 18;                // hangar centre / door
  f.padX0 = l ? f.x0 + 34 : f.x0 + 4;
  f.padX1 = l ? f.x1 - 4 : f.x1 - 34;
  f.slabX0 = l ? f.x0 + 30 : f.x0;
  f.slabX1 = l ? f.x1 : f.x1 - 30;
  f.flagX = l ? f.x1 - 2 : f.x0 + 2;
  return f;
}

// No hard ceiling: air thins with altitude so rotors and drones lose lift.
// 1 at and below y=120, about 0.53 near y=450 (a heli's practical ceiling).
export const airDensity = (y) => Math.exp(-Math.max(0, y - 120) / 520);

export const MAT = { EMPTY: 0, DIRT: 1, ROCK: 2, BEDROCK: 3, CONCRETE: 4, GRASS: 5, WOOD: 6, LEAF: 7 };
// Vegetation (wood, leaf) is terrain cells that aren't solid: everything moves
// through it, but it takes damage, replays and collapses like the rest.
const HARDNESS = [0, 1, 3, 1e9, 6, 0.9, 0.5, 0.12];
export const isVeg = (m) => m >= MAT.WOOD;
const VEG_REACH = 26, VEG_TALL = 50; // widest crown half-width and tallest tree (units), for collapseVeg
const OVERHANG = 3; // world units soil can stick out past its support before it crumbles

// Debris colours per material (rgb 0..1)
export const MAT_COLOR = [
  null,
  [0.50, 0.35, 0.20],
  [0.45, 0.44, 0.42],
  [0.2, 0.2, 0.2],
  [0.62, 0.62, 0.58],
  [0.36, 0.50, 0.20],
  [0.36, 0.25, 0.15],
  [0.24, 0.42, 0.14],
];

export class World {
  constructor(seed, terrain = 'classic') {
    this.seed = seed | 0;
    this.terrain = terrain === 'hilly' ? 'hilly' : 'classic';
    this.chunks = new Map();
    this.featCache = new Map(); this.prisonMemo = new Map();
    this.onRemove = null; // (cells[], cx, cy) for effects
    this._lc = null;      // last chunk lookup cache
    this.R = RES;         // cells per world unit (fixed for this world)
    this.baseGrow = BASE_GROW[this.terrain];
  }

  // Chunk of base i (negative i: left of home).
  baseChunk(i) { return baseChunkG(i, this.baseGrow); }
  // Base index whose chunk is ci, or null.
  baseIndexAt(ci) {
    const n = baseNear(Math.abs(ci), this.baseGrow);
    return this.baseChunk(n) === Math.abs(ci) ? Math.sign(ci) * n : null;
  }

  difficulty(x) { return Math.abs(x) / (CW * BASE_EVERY); }

  rawHeight(x) {
    const d = clamp(Math.abs(x) / (CW * BASE_EVERY * 4), 0, 1);
    if (this.terrain === 'hilly') {
      // taller, steeper hills plus a ridged layer for craggy crests
      const amp = 1.1 + d * 0.6;
      const ridge = 1 - Math.abs(fbm1(x / 70, this.seed + 9) * 2 - 1);
      const h = 85 + (fbm1(x / 120, this.seed) - 0.5) * 150 * amp + (ridge - 0.5) * 40 * amp
        + (fbm1(x / 30, this.seed + 5) - 0.5) * 34 * amp;
      return clamp(h, 20, 200);
    }
    const amp = 0.45 + d;
    const h = 80 + (fbm1(x / 110, this.seed) - 0.5) * 80 * amp + (fbm1(x / 27, this.seed + 5) - 0.5) * 18 * amp;
    return clamp(h, 26, 175);
  }

  // A chunk's prison candidate {roll, a} (left edge a), or null: the same first
  // two draws features() makes, so neighbours can be checked without generating them.
  prisonCand(ci) {
    if (Math.abs(ci) < 2 || this.baseIndexAt(ci) !== null) return null;
    const r = rng(Math.floor(hash1(ci, this.seed) * 4294967296));
    const roll = r();
    if (roll >= prisonChance(Math.abs(ci) / BASE_EVERY)) return null;
    return { roll, a: ci * CW + 14 + Math.floor(r() * (CW - 28 - PRISON_W)) };
  }

  // A chunk's prison left edge after spacing, or null. Of two neighbouring
  // prisons the lower roll stays put; the other slides within its chunk to
  // leave PRISON_GAP clear, or is dropped if it can't. Resolved lowest roll
  // first (rolls fall strictly along the recursion), so peers and chunk order agree.
  prisonX(ci) {
    if (this.prisonMemo.has(ci)) return this.prisonMemo.get(ci);
    const c = this.prisonCand(ci);
    let a = null;
    if (c) {
      let lo = ci * CW + 14, hi = (ci + 1) * CW - 14 - PRISON_W;
      for (const n of [ci - 1, ci + 1]) {
        const o = this.prisonCand(n);
        if (!o || !(o.roll < c.roll || (o.roll === c.roll && n < ci))) continue;
        const oa = this.prisonX(n);
        if (oa === null) continue;
        if (n < ci) lo = Math.max(lo, oa + PRISON_W + PRISON_GAP); else hi = Math.min(hi, oa - PRISON_GAP - PRISON_W);
      }
      if (lo <= hi) a = clamp(c.a, lo, hi);
    }
    this.prisonMemo.set(ci, a);
    return a;
  }

  // Deterministic gameplay features for a chunk: bases, prisons, hatches, enemies.
  features(ci) {
    let f = this.featCache.get(ci);
    if (f) return f;
    const r = rng(Math.floor(hash1(ci, this.seed) * 4294967296));
    const x0 = ci * CW;
    const dist = Math.abs(ci) / BASE_EVERY;
    f = [];
    const taken = [];
    const place = (w) => {
      for (let tries = 0; tries < 8; tries++) {
        const a = x0 + 14 + Math.floor(r() * (CW - 28 - w));
        if (taken.every(([b0, b1]) => a + w + 14 < b0 || a > b1 + 14)) { taken.push([a, a + w]); return a; }
      }
      return null;
    };
    if (this.baseIndexAt(ci) !== null) {
      // the hangar stands at either end of the pad (seeded per base)
      const side = hash1(ci, this.seed + 77) < 0.5 ? -1 : 1;
      f.push(baseLayout({ type: 'base', x0: x0 + 20, x1: x0 + 108, flat: true, side }));
      // two artillery emplacements flanking the base, built by its engineers
      f.push({ type: 'gun', x0: x0 + 4, x1: x0 + 16, flat: true, slot: 0 });
      f.push({ type: 'gun', x0: x0 + 112, x1: x0 + 124, flat: true, slot: 1 });
    } else {
      if (Math.abs(ci) >= 2 && r() < prisonChance(dist)) {
        const a = place(PRISON_W);
        if (a !== null) {
          // spaced from the neighbours' prisons: slid along the chunk, or none here
          const px = this.prisonX(ci);
          if (px === null) taken.pop();
          else { taken[taken.length - 1] = [px, px + PRISON_W]; f.push({ type: 'prison', x0: px, x1: px + PRISON_W, flat: true }); }
        }
      }
      if (Math.abs(ci) >= 1) {
        let nh = r() < 0.45 ? 1 : 0;
        if (r() < 0.15) nh++;
        for (let i = 0; i < nh; i++) {
          const a = place(12);
          if (a !== null) f.push({ type: 'hatch', x0: a, x1: a + 12, flat: true });
        }
      }
      if (Math.abs(ci) >= 2) {
        const nt = Math.floor(r() * Math.min(3, 1.2 + dist * 0.4)); // avg ~0.2/chunk near home to 1 far out, max 2
        for (let i = 0; i < nt; i++) {
          let x = x0 + 10 + r() * (CW - 20);
          for (const [a, b] of taken) if (x > a - 14 && x < b + 14) x = x - a < b - x ? a - 16 : b + 16;
          f.push({ type: 'tank', x });
        }
      }
      if (Math.abs(ci) >= 5 && r() < Math.min(0.75, dist * 0.25)) {
        const nd = 1 + (r() < dist * 0.12 ? 1 : 0);
        for (let i = 0; i < nd; i++) f.push({ type: 'drone', x: x0 + 10 + r() * (CW - 20) });
      }
    }
    for (const ft of f) {
      if (ft.flat) ft.h = Math.round(this.rawHeight((ft.x0 + ft.x1) / 2));
    }
    for (const ft of f) if (ft.type === 'gun') ft.h = f[0].h; // level with the base
    this.featCache.set(ci, f);
    return f;
  }

  // Trees and bushes rooted in chunk ci (deterministic): clumped by noise into
  // copses, kept off base chunks and clear of prisons/hatches. Each is
  // { kind: 'tree'|'pine'|'bush', x, ...size }, drawn by plantVeg (which also
  // draws ones from neighbouring chunks that reach across the edge).
  vegetation(ci) {
    this.vegCache ??= new Map();
    let v = this.vegCache.get(ci);
    if (v) return v;
    v = [];
    this.vegCache.set(ci, v);
    if (this.baseIndexAt(ci) !== null) return v;
    const r = rng(Math.floor(hash1(ci, this.seed + 4242) * 4294967296));
    const x0 = ci * CW;
    const blocked = this.features(ci).filter((f) => f.flat).map((f) => [f.x0 - 8, f.x1 + 8]);
    const nearBase = (x, w) => (x - w < x0 && this.baseIndexAt(ci - 1) !== null) || (x + w >= x0 + CW && this.baseIndexAt(ci + 1) !== null);
    const free = (x, w) => !nearBase(x, w) && blocked.every(([a, b]) => x + w < a || x - w > b);
    const tries = 12;
    for (let i = 0; i < tries; i++) {
      const x = x0 + r() * CW;
      const grove = noise2(x / 90, 3.7, this.seed + 61); // copses and clearings
      const roll = r(), kind = r() < 0.35 ? 'pine' : 'tree';
      if (roll < grove * 0.75 - 0.1) {
        const t = kind === 'pine'
          ? { kind, x, trunk: 1.5 + r() * 1, h: 14 + r() * 14, w: 7 + r() * 4 }
          : { kind, x, trunk: 2 + r() * 1.5, h: 12 + r() * 12, w: 8 + r() * 6, s: r() };
        if (free(x, t.w + 1)) v.push(t);
      } else if (roll < grove * 0.9 + 0.15) {
        const b = { kind: 'bush', x, w: 2.5 + r() * 3.5, s: r() };
        if (free(x, b.w * 1.8)) v.push(b);
      }
    }
    return v;
  }

  // Draw vegetation into a freshly generated chunk (only into empty cells, so
  // it never displaces ground). Roots sit on the ground cell under each column.
  plantVeg(ci, data) {
    const R = this.R, CC = CW * R, HC = WH * R, q = 1 / R, s = this.seed;
    const put = (x, y, m) => {
      const lx = Math.floor(x * R) - ci * CC, cy = Math.floor(y * R);
      if (lx < 0 || lx >= CC || cy < 0 || cy >= HC) return;
      const i = cy * CC + lx;
      if (!data[i] || (m === MAT.WOOD && data[i] === MAT.LEAF)) data[i] = m;
    };
    const ground = (x) => this.heightAt(x) + 1; // generate fills y < heightAt + 1
    // a ragged blob of leaves: denser in the middle, sparse at the rim
    const blob = (cx, cy, rx, ry, seed) => {
      for (let y = cy - ry; y <= cy + ry; y += q) for (let x = cx - rx; x <= cx + rx; x += q) {
        const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
        if (d > 1) continue;
        const wob = noise2(x / 3, y / 3, seed) * 0.45;
        if (d + wob * 0.6 < 0.82 || hash2(Math.floor(x * R), Math.floor(y * R), seed) > (d - 0.55) * 2.2) put(x, y, MAT.LEAF);
      }
    };
    for (const c of [ci - 1, ci, ci + 1]) for (const [k, t] of this.vegetation(c).entries()) {
      const sd = s + c * 97 + k * 13;
      if (t.kind === 'bush') {
        const g = ground(t.x);
        blob(t.x, g + t.w * 0.45, t.w, t.w * 0.7, sd);
        if (t.s > 0.4) blob(t.x + t.w * 0.8, g + t.w * 0.3, t.w * 0.6, t.w * 0.5, sd + 1);
        continue;
      }
      // trunk from the ground (lowest root column) up
      const g = Math.min(ground(t.x - t.trunk / 2), ground(t.x + t.trunk / 2)) - q;
      const top = g + t.h;
      for (let x = t.x - t.trunk / 2; x < t.x + t.trunk / 2; x += q) for (let y = g; y < top; y += q) put(x, y, MAT.WOOD);
      if (t.kind === 'pine') {
        // stacked tiers narrowing to a point
        for (let y = g + t.h * 0.3; y < top + t.w * 0.9; y += q) {
          const f = (y - g - t.h * 0.3) / (t.h * 0.7 + t.w * 0.9);
          const tier = 1 - ((y - g) % 4.5) / 4.5 * 0.35;
          const hw = t.w * (1 - f) * tier;
          for (let x = t.x - hw; x <= t.x + hw; x += q) {
            if (Math.abs(x - t.x) > hw - q && hash2(Math.floor(x * R), Math.floor(y * R), sd) < 0.5) continue;
            put(x, y, MAT.LEAF);
          }
        }
      } else {
        // a couple of branches, then a crown of overlapping blobs
        for (const side of [-1, 1]) {
          const by = g + t.h * (0.55 + 0.2 * (side > 0 ? t.s : 1 - t.s));
          for (let d = 0; d < t.w * 0.55; d += q) put(t.x + side * (t.trunk / 2 + d), by + d * 0.6, MAT.WOOD);
        }
        blob(t.x, top + t.w * 0.25, t.w, t.w * 0.7, sd);
        blob(t.x - t.w * 0.6, top - t.w * 0.15, t.w * 0.6, t.w * 0.5, sd + 1);
        blob(t.x + t.w * 0.6, top - t.w * 0.1 + t.s, t.w * 0.65, t.w * 0.5, sd + 2);
      }
    }
  }

  heightAt(x) {
    const ci = Math.floor(x / CW);
    let h = this.rawHeight(x);
    const lx = x - ci * CW;
    const near = lx < 12 ? [ci - 1, ci] : lx >= CW - 12 ? [ci, ci + 1] : [ci];
    for (const f of near.flatMap((c) => this.features(c))) {
      if (!f.flat) continue;
      const out = x < f.x0 ? f.x0 - x : x > f.x1 ? x - f.x1 : 0;
      const t = 1 - smoothstep(0, 10, out);
      h = lerp(h, f.h, t);
    }
    return Math.floor(h * RES) / RES; // surface snaps to the cell grid
  }

  baseCenter(baseIndex) {
    const ci = this.baseChunk(baseIndex);
    const f = this.features(ci)[0];
    return { x: (f.x0 + f.x1) / 2, y: f.h + 1, x0: f.x0, x1: f.x1, side: f.side, door: f.door, padX0: f.padX0, padX1: f.padX1 };
  }

  nearestBase(x) {
    const s = x < 0 ? -1 : 1, n = baseNear(Math.max(0, Math.abs(x) / CW - 0.5), this.baseGrow);
    // base centres sit mid-chunk: pick the closer of the two bracketing bases
    const near = (i) => Math.abs((this.baseChunk(i) + 0.5) * CW - x);
    const bi = (near(s * (n + 1)) < near(s * n) ? s * (n + 1) : s * n) + 0; // no -0
    return { index: bi, ...this.baseCenter(bi) };
  }

  chunk(ci) {
    let c = this.chunks.get(ci);
    if (!c) { c = this.generate(ci); this.chunks.set(ci, c); }
    return c;
  }

  // Cells are stored at RES per world unit: a chunk is CC x HC cells. All
  // methods take and return world units.
  generate(ci) {
    const R = this.R, CC = CW * R, HC = WH * R;
    const data = new Uint8Array(CC * HC);
    const bg = new Uint8Array(CC * HC); // 1 = backdrop wall behind (originally underground)
    const s = this.seed;
    for (let lx = 0; lx < CC; lx++) {
      const cx = ci * CC + lx, x = cx / R;
      const h = this.heightAt(x);
      for (let cy = 0; cy < HC; cy++) {
        const y = cy / R;
        if (y >= h + 1) break;
        if (y < h - 3) bg[cy * CC + lx] = 255;
        let m = MAT.DIRT;
        const depth = h - y;
        if (depth <= 1) m = MAT.GRASS;
        const rn = fbm2(x / 22, y / 15, s + 11);
        if (depth > 2 && rn > 0.63 - Math.min(depth, 70) * 0.0028) m = MAT.ROCK;
        if (depth > 14 && y > 10) {
          const cv = fbm2(x / 38, y / 14, s + 23);
          if (Math.abs(cv - 0.5) < 0.035 && noise2(x / 60, y / 40, s + 31) > 0.62) m = MAT.EMPTY;
        }
        if (y < 3 || (y < 7 && hash2(cx, cy, s) < 0.45)) m = MAT.BEDROCK;
        data[cy * CC + lx] = m;
      }
    }
    // Feature structures carved into the terrain: concrete over world x in
    // [xa, xb] (inclusive units) and y in [ya, yb]
    const slab = (xa, xb, ya, yb) => {
      for (let cx = xa * R; cx < (xb + 1) * R; cx++) {
        const lx = cx - ci * CC;
        if (lx < 0 || lx >= CC) continue;
        for (let cy = ya * R; cy < (yb + 1) * R; cy++) data[cy * CC + lx] = MAT.CONCRETE;
      }
    };
    for (const f of this.features(ci)) {
      if (f.type === 'base') slab(f.slabX0, f.slabX1, f.h - 3, f.h);
      else if (f.type === 'prison') slab(f.x0 - 2, f.x1 + 2, f.h - 2, f.h);
      else if (f.type === 'gun') slab(f.x0, f.x1, f.h - 2, f.h);
      else if (f.type === 'hatch') slab(f.x0 - 1, f.x1, f.h - 2, f.h);
    }
    this.plantVeg(ci, data);
    // orig: the generated state, so base engineers know what to rebuild
    return { ci, data, orig: data.slice(), bg, dirty: true, tex: null, bgTex: null };
  }

  _cell(x, y) { // world -> [chunk, index] or null outside the column range
    const R = this.R, cx = Math.floor(x * R), cy = Math.floor(y * R), CC = CW * R;
    const ci = Math.floor(cx / CC);
    let c = this._lc;
    if (!c || c.ci !== ci) { c = this.chunk(ci); this._lc = c; }
    return [c, cy * CC + (cx - ci * CC)];
  }

  get(x, y) {
    if (y < 0) return MAT.BEDROCK;
    if (y >= WH) return MAT.EMPTY;
    const [c, i] = this._cell(x, y);
    return c.data[i];
  }

  solid(x, y) { const m = this.get(x, y); return m !== MAT.EMPTY && m < MAT.WOOD; }

  // Remove cells around (cx,cy) (world units). Deterministic for a given seed
  // and prior state. onRemove gets [x, y, mat] per cell (cell corner, world).
  // A negative power hits vegetation only (bullets through leaves, rotors).
  damage(cx, cy, r, power, seed) {
    const removed = [], R = this.R, q = 1 / R, vegOnly = power < 0;
    power = Math.abs(power);
    const x0 = Math.floor((cx - r) * R), x1 = Math.ceil((cx + r) * R);
    const y0 = Math.max(0, Math.floor((cy - r) * R)), y1 = Math.min(WH * R - 1, Math.ceil((cy + r) * R));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = (x + 0.5) * q - cx, dy = (y + 0.5) * q - cy;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d > r) continue;
        const [c, i] = this._cell(x * q, y * q);
        const m = c.data[i];
        if (m === MAT.EMPTY || m === MAT.BEDROCK || vegOnly && !isVeg(m)) continue;
        const p = (power * (0.35 + (1 - d / r))) / HARDNESS[m];
        if (hash2(x, y, seed) < p) {
          c.data[i] = MAT.EMPTY; c.dirty = true;
          removed.push(x * q, y * q, m);
        }
      }
    }
    if (removed.length) this.collapse(cx, cy, r, removed);
    if (removed.length && this.onRemove) this.onRemove(removed, cx, cy);
    return removed;
  }

  // Terrain has to hang off something. After a crater, in a box around it:
  // soil overhangs longer than OVERHANG crumble, then any 4-connected pocket
  // that touches neither the box edge (assumed to connect onward) nor bedrock
  // is floating and crumbles. Crumbled cells are appended to `removed` (debris). Deterministic, so peers replaying the
  // same damage edit collapse the same cells.
  collapse(cx, cy, r, removed) {
    const R = this.R, q = 1 / R, m = r + 10;
    const x0 = Math.floor((cx - m) * R), x1 = Math.ceil((cx + m) * R);
    const y0 = Math.max(0, Math.floor((cy - m) * R)), y1 = Math.min(WH * R - 1, Math.ceil((cy + m) * R));
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const mat = new Uint8Array(bw * bh), seen = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) mat[y * bw + x] = this.get((x0 + x) * q, (y0 + y) * q);
    const kill = (i) => {
      const wx = (x0 + i % bw) * q, wy = (y0 + ((i / bw) | 0)) * q;
      const [c, k] = this._cell(wx, wy);
      removed.push(wx, wy, mat[i]);
      c.data[k] = MAT.EMPTY; c.dirty = true; mat[i] = 0;
    };
    // 1) Overhangs. Soil (dirt, grass) can only reach OVERHANG units sideways
    // from something under it; beyond that it crumbles. Rows are processed
    // bottom-up, so a thick cantilevered slab peels away in one sweep. Rock,
    // concrete and bedrock span freely (they count as support themselves).
    // A segment running into the box edge is assumed supported beyond it.
    const span = OVERHANG * R, dist = new Int32Array(bw), soft = (m) => m === MAT.DIRT || m === MAT.GRASS;
    for (let y = 1; y < bh - 1; y++) {
      const row = y * bw;
      for (let x = 0; x < bw;) {
        if (!mat[row + x] || isVeg(mat[row + x])) { x++; continue; }
        let x2 = x;
        while (x2 < bw && mat[row + x2] && !isVeg(mat[row + x2])) x2++;
        const held = (i) => (mat[i - bw] !== 0 && !isVeg(mat[i - bw])) || !soft(mat[i]);
        let last = x === 0 ? -1 : -1e9;
        for (let k = x; k < x2; k++) { if (held(row + k)) last = k; dist[k] = k - last; }
        last = x2 === bw ? bw : 1e9;
        for (let k = x2 - 1; k >= x; k--) { if (held(row + k)) last = k; dist[k] = Math.min(dist[k], last - k); }
        for (let k = x; k < x2; k++) if (dist[k] > span) kill(row + k);
        x = x2;
      }
    }
    // 2) Islands (vegetation doesn't hold soil up)
    const stack = [], group = [];
    for (let start = 0; start < mat.length; start++) {
      if (!mat[start] || seen[start] || isVeg(mat[start])) continue;
      let anchored = false;
      stack.length = 0; group.length = 0;
      stack.push(start); seen[start] = 1;
      while (stack.length) {
        const i = stack.pop(), x = i % bw, y = (i / bw) | 0;
        group.push(i);
        if (mat[i] === MAT.BEDROCK || x === 0 || x === bw - 1 || y === 0 || y === bh - 1) anchored = true;
        for (const j of [x > 0 ? i - 1 : -1, x < bw - 1 ? i + 1 : -1, y > 0 ? i - bw : -1, y < bh - 1 ? i + bw : -1]) {
          if (j < 0 || !mat[j] || isVeg(mat[j]) || seen[j]) continue;
          seen[j] = 1; stack.push(j);
        }
      }
      if (anchored) continue;
      for (const i of group) kill(i);
    }
    // only when this edit touched a plant or the ground right under one
    for (let i = 0; i < removed.length; i += 3) {
      if (isVeg(removed[i + 2]) || isVeg(this.get(removed[i], removed[i + 1] + q))) { this.collapseVeg(cx, cy, r, removed); break; }
    }
  }

  // Trees and bushes stand while they touch ground: a cut trunk drops its
  // crown. Own box, tall and wide enough to hold the largest tree whole
  // (one touching the box edge is assumed to stand).
  collapseVeg(cx, cy, r, removed) {
    const R = this.R, q = 1 / R;
    const x0 = Math.floor((cx - r - VEG_REACH) * R), x1 = Math.ceil((cx + r + VEG_REACH) * R);
    const y0 = Math.max(0, Math.floor((cy - r - 10) * R)), y1 = Math.min(WH * R - 1, Math.ceil((cy + r + VEG_TALL) * R));
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const mat = new Uint8Array(bw * bh), seen = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) mat[y * bw + x] = this.get((x0 + x) * q, (y0 + y) * q);
    const stack = [], group = [];
    for (let start = 0; start < mat.length; start++) {
      if (!isVeg(mat[start]) || seen[start]) continue;
      let anchored = false;
      stack.length = 0; group.length = 0;
      stack.push(start); seen[start] = 1;
      while (stack.length) {
        const i = stack.pop(), x = i % bw, y = (i / bw) | 0;
        group.push(i);
        if (x === 0 || x === bw - 1 || y === 0 || y === bh - 1) anchored = true;
        for (const j of [x > 0 ? i - 1 : -1, x < bw - 1 ? i + 1 : -1, y > 0 ? i - bw : -1, y < bh - 1 ? i + bw : -1]) {
          if (j < 0 || !mat[j]) continue;
          if (!isVeg(mat[j])) { anchored = true; continue; } // resting on ground
          if (!seen[j]) { seen[j] = 1; stack.push(j); }
        }
      }
      if (anchored) continue;
      for (const i of group) {
        const wx = (x0 + i % bw) * q, wy = (y0 + ((i / bw) | 0)) * q;
        const [c, k] = this._cell(wx, wy);
        removed.push(wx, wy, mat[i]);
        c.data[k] = MAT.EMPTY; c.dirty = true;
      }
    }
  }

  // Rebuild one removed cell with its original material. Replayable: a no-op
  // if the cell is already solid.
  fill(x, y) {
    if (y < 0 || y >= WH) return 0;
    const [c, i] = this._cell(x, y);
    if (c.data[i] || !c.orig[i]) return 0;
    c.data[i] = c.orig[i]; c.dirty = true;
    return c.orig[i];
  }

  // Cells removed since generation in world columns [x0, x1], lowest first per
  // cell column (so rebuilt ground is always supported). Returns flat [x, y, ...]
  // of cell corners in world units.
  damagedCells(x0, x1, limit = 64) {
    const out = [], R = this.R, CC = CW * R, HC = WH * R;
    for (let cx = Math.floor(x0 * R); cx < (x1 + 1) * R && out.length < limit * 2; cx++) {
      const ci = Math.floor(cx / CC), c = this.chunk(ci), lx = cx - ci * CC;
      for (let cy = 0; cy < HC; cy++) {
        const i = cy * CC + lx;
        if (!c.data[i] && c.orig[i]) { out.push(cx / R, cy / R); break; }
      }
    }
    return out;
  }

  // Top of solid ground (world y), scanning down from y+up.
  groundBelow(x, y, up = 6, down = 40) {
    const R = this.R, q = 1 / R;
    const top = Math.min(WH * R - 1, Math.floor((y + up) * R));
    const bot = Math.max(0, Math.floor((y - down) * R));
    let prevEmpty = !this.solid(x, (top + 1) * q);
    for (let yy = top; yy >= bot; yy--) {
      const s = this.solid(x, yy * q);
      if (s && prevEmpty) return (yy + 1) * q;
      prevEmpty = !s;
    }
    return null;
  }
}
