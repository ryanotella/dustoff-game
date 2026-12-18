// Game state, simulation loop, effects, and multiplayer glue.
import { World, CW, WH, MAT, MAT_COLOR, isVeg } from './world.js';
import { Particles, PK } from './particles.js';
import { Heli, Tank, Drone, Prison, Hatch, Civ, Base, Gun, Eng, Wreck, DRONE_LEASH } from './entities.js';
import { makeCivMasks } from './sprites.js';
import { clamp, rand, randInt, hash1 } from './util.js';
import { RES } from './res.js';

const PROJ = {
  b: { dmg: 4, grav: 0, life: 1.1 },   // player gun
  e: { dmg: 5, grav: 0, life: 1.6 },   // drone gun
  s: { dmg: 16, grav: 40, life: 6 },   // tank shell
  a: { dmg: 0, grav: 30, life: 3 },    // base flak: time/proximity fused airburst
  h: { dmg: 0, grav: 30, life: 5 },    // base HE vs tanks: same fusing, heavier burst
};
const FRIENDLY = { b: true, a: true, h: true };
export const BURST = { a: 0.8, h: 1.1 }; // base shell burst sizes (friendly: hurt only enemies)
const isBase = (k) => k === 'a' || k === 'h';
const SPARK_CONE = 0.9; // half-width (rad) of a ricochet's spark spray around the way the round came
const CIV_SPOT = 150; // how far a civilian out in the open reports enemies to the minimap
const GROUNDED = new Set(['prison', 'base', 'gun', 'tank']); // sprites standing on the ground
const MAX_WRECKS = 10; // oldest crash sites are cleared beyond this
const isEnemy = (e) => !e.dead && (e.type === 'tank' || e.type === 'drone');

export class Game {
  constructor(renderer, sound, opts) {
    this.r = renderer; this.sound = sound;
    this.net = opts.net || null;
    this.world = new World(opts.seed, opts.terrain);
    this.world.onRemove = (cells, cx, cy) => this.onTerrainRemove(cells, cx, cy);
    this.particles = new Particles(14000);
    this.projectiles = [];
    this.ents = new Map();
    this.chunkEnts = new Map();
    this.remote = new Map();
    this.civMasks = makeCivMasks();
    this.homeCivs = [];
    this.stats = { rescued: 0, lost: 0 };
    this.lives = this.net ? Infinity : 5;
    this.gameOver = false;
    this.time = 0;
    this.structs = [];
    this.wrecks = [];
    this.toasts = [];
    this.editBuf = [];
    this.netT = 0; this.snapT = 0; this.interestKey = '';
    this.me = new Heli(this, this.net ? this.net.id : 'me', opts.color || 0);
    this.me.name = opts.name || 'Pilot';
    this.me.respawn(this.world.baseCenter(opts.spawnBase || 0));
    this.cam = [this.me.x, this.me.y];
    if (this.net) this.net.onMessage = (m) => this.onNet(m);
  }

  // ---------------------------------------------------------------- queries
  helis() {
    const out = [];
    if (!this.me.dead) out.push(this.me);
    for (const h of this.remote.values()) if (!h.dead) out.push(h);
    return out;
  }
  isLocal(h) { return h === this.me; }
  owns(ci) { return !this.net || this.net.owners.get(ci) === this.net.id; }
  nearestHeli(x, y, range) {
    let best = null, bd = range;
    for (const h of this.helis()) { const d = Math.hypot(h.x - x, h.y - y); if (d < bd) { bd = d; best = h; } }
    return best;
  }
  nearestLandedHeli(x, y) {
    let best = null, bd = 170;
    for (const h of this.helis()) {
      // door within reach: skids no higher than head height above the civilian
      // up to head height on open ground; a heli parked on a building is
      // reachable by climbing it (Civ.update)
      if (!h.doorOpen || h.passengers >= h.cap || h.skidY - y < -4 || h.skidY - y > (h.landed ? 60 : 7)) continue; // 60: a roof seen from a crater beside the building
      const d = Math.abs(h.x - x);
      if (d < bd) { bd = d; best = h; }
    }
    return best;
  }
  // Enemy target acquisition: helis are spotted further away the higher they
  // fly (Heli.vis); built base artillery draws fire too.
  nearestTarget(x, y, range) {
    let best = null, bd = Infinity;
    for (const h of this.helis()) {
      const d = Math.hypot(h.x - x, h.y - y);
      if (d < range * (h.vis || 1) && d < bd) { bd = d; best = h; }
    }
    for (const e of this.activeEnts()) {
      if (e.type !== 'gun' || !e.online) continue;
      const d = Math.hypot(e.x - x, e.y - y);
      if (d < range && d < bd) { bd = d; best = e; }
    }
    return best;
  }
  nearestEnemy(x, y, range) {
    let best = null, bd = range;
    for (const e of this.activeEnts()) {
      if (!isEnemy(e)) continue;
      const d = Math.hypot(e.x - x, e.y - y) * (e.type === 'drone' ? 0.8 : 1); // drones first
      if (d < bd) { bd = d; best = e; }
    }
    return best;
  }
  // Civilians and engineers out in the open (not inside a prison or hangar).
  openCivs() {
    const out = [];
    for (const e of this.ents.values()) if ((e.type === 'civ' || e.type === 'eng') && e.state !== Civ.STATE.GONE && e.state !== Civ.STATE.DEAD) out.push(e);
    for (const c of this.homeCivs) if (c.state !== Civ.STATE.DEAD) out.push(c);
    return out;
  }
  // Enemies shown on the minimap: within the heli's radar, or within
  // CIV_SPOT of any civilian out in the open (they report what they see).
  mapEnemies(radar) {
    const me = this.me, civs = this.openCivs(), out = [];
    for (const e of this.ents.values()) { // every loaded entity, like the rest of the minimap
      if (!isEnemy(e)) continue;
      const byHeli = !me.dead && Math.abs(e.x - me.x) <= radar;
      if (byHeli || civs.some((c) => Math.hypot(c.x - e.x, c.y - e.y) <= CIV_SPOT)) out.push({ e, byHeli });
    }
    return out;
  }
  // Bases held (civilians or engineers living there), by base index. Bases
  // never visited aren't known, so they don't count.
  controlledBases() {
    const out = [];
    for (const e of this.ents.values()) if (e.type === 'base' && e.controlled) out.push(e.index);
    return out.sort((a, b) => a - b);
  }
  trackControl() {
    const now = new Set(this.controlledBases());
    if (this.held) {
      for (const i of now) if (!this.held.has(i)) this.msg(`BASE ${i} SECURED`, '#9be564');
      for (const i of this.held) if (!now.has(i)) this.msg(`BASE ${i} LOST`, '#ff6b6b');
    }
    this.held = now;
  }
  // Buildings (prisons, hangars, artillery) are solid in the play plane for
  // everything: projectiles from either side, and helicopters.
  structAt(x, y) {
    for (const e of this.structs) if (e.hitTest(x, y)) return e;
    return null;
  }
  solidAt(x, y) { return this.world.solid(x, y) || !!this.structAt(x, y); }
  // Engineers don't rebuild ground into a helicopter or onto a civilian.
  canFill(x, y) {
    for (const h of this.helis()) if (Math.abs(h.x - x) < 23 && y > h.y - 9 && y < h.y + 9) return false;
    return true;
  }
  netSend(m) { if (this.net) this.net.send(m); }
  msg(text, color = '#fff') { this.toasts.push({ text, color, t: 2.5 }); }

  // ---------------------------------------------------------------- entities
  spawnChunkEnts(ci) {
    if (this.chunkEnts.has(ci)) return this.chunkEnts.get(ci);
    const set = new Set();
    this.chunkEnts.set(ci, set);
    this.world.chunk(ci);
    this.world.features(ci).forEach((f, i) => {
      const id = `${ci}:${i}`;
      let e = null;
      if (f.type === 'base') e = new Base(this, id, ci, f);
      else if (f.type === 'prison') e = new Prison(this, id, ci, f);
      else if (f.type === 'hatch') e = new Hatch(this, id, ci, f);
      else if (f.type === 'tank') e = new Tank(this, id, ci, f.x);
      else if (f.type === 'drone') e = new Drone(this, id, ci, f.x);
      else if (f.type === 'gun') e = new Gun(this, id, ci, f);
      if (e) { set.add(e); this.ents.set(id, e); }
    });
    return set;
  }
  addEnt(e) { this.spawnChunkEnts(e.ci).add(e); this.ents.set(e.id, e); }
  removeEnt(e) { this.chunkEnts.get(e.ci)?.delete(e); this.ents.delete(e.id); }

  spawnCiv(parent, x, y) {
    const id = `${parent.id}/${parent.released}`;
    if (this.ents.has(id)) return;
    const c = new Civ(this, id, parent.ci, x, y, Math.floor(hash1(parent.released, parent.x | 0) * 4));
    if (parent.type === 'prison') {
      // run clear of the building, alternating sides, and wait outside it
      const side = parent.released % 2 ? 1 : -1;
      c.outX = c.homeX = parent.x + side * (parent.mask.w / 2 + 5 + hash1(parent.released, 21) * 16);
    }
    this.addEnt(c);
  }

  board(civ, heli) {
    civ.state = Civ.STATE.GONE;
    this.removeEnt(civ);
    if (heli === this.me) this.boardMe(1);
    else this.netSend({ t: 'board', to: heli.id, n: 1 });
  }
  boardMe(n) {
    this.me.passengers = Math.min(this.me.cap, this.me.passengers + n);
    this.sound.blip(true);
    if (this.me.passengers === this.me.cap) this.msg('FULL - RETURN TO BASE', '#7bdff2');
  }
  rescued(heli, base) {
    this.stats.rescued++;
    this.sound.blip(false);
    const c = new Civ(this, 'home' + Math.random(), 0, heli.x, heli.skidY + 0.1, randInt() % 4);
    c.state = Civ.STATE.HOME; c.targetX = base.x0 + 18; c.baseIndex = base.index;
    this.homeCivs.push(c);
    if (heli.passengers === 0) this.msg(`${this.stats.rescued} RESCUED`, '#9be564');
  }
  // Passenger parachuted out over a base (C): lands on the pad, walks in.
  paradrop(heli, base) {
    this.stats.rescued++;
    this.sound.blip(false);
    const c = new Civ(this, 'para' + Math.random(), 0, heli.x, heli.skidY - 1, randInt() % 4);
    c.state = Civ.STATE.PARA; c.paraT = 0; c.chute = 0;
    c.vx = heli.vx * 0.6; c.vy = Math.min(0, heli.vy);
    c.landX = (base.padX0 + base.padX1) / 2 + (Math.random() - 0.5) * 16;
    c.targetX = base.x0 + 18; c.baseIndex = base.index;
    this.homeCivs.push(c);
    if (heli.passengers === 0) this.msg(`${this.stats.rescued} RESCUED`, '#9be564');
  }
  // A rescued civilian reached the hangar door: they shelter inside that base
  // (and may later volunteer as engineers).
  civHome(c) { this.recruit(this.world.baseChunk(c.baseIndex)); }
  recruit(ci) {
    this.spawnChunkEnts(ci);
    const b = this.ents.get(`${ci}:0`);
    if (!b || b.type !== 'base') return;
    if (this.owns(ci)) b.civs++; else this.netSend({ t: 'recruit', ci });
  }
  // Hangar door a free civilian can walk to on their own
  hangarNear(x, y) {
    const b = this.world.nearestBase(x), door = b.x0 + 18;
    return Math.abs(door - x) < 160 && Math.abs(b.y - y) < 40 ? { x: door, index: b.index } : null;
  }
  civShelter(civ, index) {
    civ.state = Civ.STATE.GONE;
    this.removeEnt(civ);
    this.stats.rescued++;
    this.sound.blip(false);
    this.msg('CIVILIAN REACHED THE HANGAR', '#9be564');
    this.recruit(this.world.baseChunk(index));
  }
  baseAt(x) {
    const ci = this.world.baseChunk(this.world.nearestBase(x).index);
    this.spawnChunkEnts(ci);
    return this.ents.get(`${ci}:0`);
  }
  civLost() { this.stats.lost++; }
  // Parachutists (local-only, in homeCivs) still in the air
  *paraCivs() { for (const c of this.homeCivs) if (c.state === Civ.STATE.PARA) yield c; }
  // A rescued civilian (homeCivs) killed before reaching the hangar: no longer rescued
  civHurt(c, text = 'CIVILIAN HIT') {
    if (c.state === Civ.STATE.DEAD) return;
    c.kill();
    this.stats.rescued--;
    this.msg(text, '#ff6b6b');
  }
  // Rotor blades (main disc and tail rotor) of every spinning heli against
  // parachutists: the body is cut down, a shredded canopy drops them.
  rotorStrikes() {
    for (const h of this.helis()) {
      if (h.crashed || h.rotorSpeed < 10 || !h.mask) continue;
      const [rx, ry] = h.toWorld(22.5, h.mask.h + 0.3), [tx, ty] = h.toWorld(1, h.mask.h - 4);
      const ux = Math.cos(h.rot), uy = Math.sin(h.rot);
      for (const c of this.paraCivs()) {
        if (Math.abs(c.x - h.x) > 40 || Math.abs(c.y - h.y) > 40) continue;
        let body = Math.hypot(c.x - tx, c.y + 3.5 - ty) < 5, canopy = false;
        for (let i = -23; i <= 23 && !body; i += 1) { // sample along the blade disc
          const px = rx + ux * i, py = ry + uy * i;
          if (Math.abs(px - c.x) < 1.6 && Math.abs(py - c.y - 3.5) < 4.5) body = true;
          else if (c.canopyAt(px, py, 0.5)) canopy = true;
        }
        if (body) {
          this.civHurt(c, 'CIVILIAN HIT BY ROTOR');
          this.sound.thud(c.x, c.y, 0.8);
          this.dustPuff(c.x, c.y + 4, 4, [0.55, 0.12, 0.1]);
        } else if (canopy && !c.cut) {
          c.cut = true;
          this.msg('PARACHUTE SHREDDED', '#ff6b6b');
          this.dustPuff(c.x, c.y + 14, 6, [0.92, 0.9, 0.82]);
        }
      }
    }
  }
  civCrushed(civ) {
    civ.kill();
    this.sound.thud(civ.x, civ.y, 1);
    this.msg('CIVILIAN CRUSHED', '#ff6b6b');
  }

  // ---------------------------------------------------------------- weapons & damage
  fireProjectile(p, auth = true) {
    const d = PROJ[p.k];
    const pr = { ...p, auth, life: p.fuse || d.life, grav: d.grav, dmg: d.dmg };
    this.projectiles.push(pr);
    if (auth) {
      const m = { t: 'shot', k: p.k, x: +p.x.toFixed(1), y: +p.y.toFixed(1), vx: +p.vx.toFixed(1), vy: +p.vy.toFixed(1) };
      if (p.fuse) m.fuse = +p.fuse.toFixed(2);
      this.netSend(m);
    }
  }

  terrainDamage(x, y, r, power) {
    // round first: peers replay the exact same op
    const seed = randInt();
    x = Math.round(x * 10) / 10; y = Math.round(y * 10) / 10;
    const rm = this.world.damage(x, y, r, power, seed);
    if (this.net) this.editBuf.push([x, y, r, power, seed]);
    return rm;
  }

  // Engineer rebuilds one cell. Logged as a 3-element edit [x, y, 0] so
  // peers and late joiners replay it in order with the damage edits.
  terrainFill(x, y) {
    if (!this.canFill(x, y)) return 0;
    const m = this.world.fill(x, y);
    if (!m) return 0;
    if (this.net) this.editBuf.push([x, y, 0]);
    const c = MAT_COLOR[m];
    if (Math.random() < 0.3) this.particles.spawn(PK.DUST, x + 0.5, y + 1, (Math.random() - 0.5) * 4, 3, 0.6, 2.5, c[0], c[1], c[2], 0.35, -2, 1, 2);
    return m;
  }

  // dir: the hitting projectile's velocity (steel sparks spray back toward it)
  hitEntity(ent, wx, wy, dmg, r, dir = null) {
    if (ent.type === 'civ' || ent.type === 'eng') {
      if (this.owns(ent.ci)) ent.kill();
      this.netSend({ t: 'hit', id: ent.id, ci: ent.ci, civ: 1 });
      if (ent.type === 'civ') this.msg('CIVILIAN HIT', '#ff6b6b');
      return;
    }
    const [lx, ly] = ent.toLocal(wx, wy);
    const rm = ent.mask.removeNear(lx, ly, r);
    if (GROUNDED.has(ent.type)) for (const i of ent.mask.dropFloating()) rm.push(i); // cut-off bits fall
    this.materialFx(ent, wx, wy, rm, dir);
    if (this.owns(ent.ci)) ent.damage(dmg);
    const m = { t: 'hit', id: ent.id, ci: ent.ci, lx: +lx.toFixed(1), ly: +ly.toFixed(1), dmg, rm };
    if (dir) m.a = +Math.atan2(dir[1], dir[0]).toFixed(2);
    this.netSend(m);
  }

  materialFx(ent, wx, wy, rm, dir = null) {
    const m = ent.mask;
    for (const i of rm) {
      const [x, y] = ent.toWorld(...m.cellPos(i));
      const c = m.cellColor(i);
      this.particles.spawn(PK.DEBRIS, x, y, rand(-25, 25), rand(10, 45), rand(0.8, 1.6), 1 / RES, c[0], c[1], c[2], 1, 70, 0.4);
    }
    if (m.material === 'brick') {
      const n = rm.length / (RES * RES);
      this.dustPuff(wx, wy, 3 + n, [0.62, 0.5, 0.42]);
      this.sound.thud(wx, wy, 1 + n / 2);
    } else {
      // steel: a white flash and a spray of streaking sparks, back toward
      // where the hit came from when we know (ricochet), else all round
      const n = rm.length / (RES * RES);
      this.flash(wx, wy, 5 + Math.min(4, n));
      this.sparks(wx, wy, 14 + n * 3, dir && [-dir[0], -dir[1]]);
      this.sound.scratch(wx, wy);
    }
  }

  damageHeli(h, wx, wy, r, dmg, dir = null) {
    if (h !== this.me || h.dead) return;
    const [lx, ly] = h.toLocal(wx, wy);
    const rm = h.mask.removeNear(lx, ly, r, Math.random, Math.min(1, 0.3 + dmg / 15));
    this.materialFx(h, wx, wy, rm, dir);
    if (rm.length) this.netSend({ t: 'hmask', rm });
    h.hp -= dmg;
    this.hurtT = 0.25;
    if (h.hp < 30) this.sound.alarm();
    if (h.hp <= 0) this.heliDie();
  }

  heliDie() {
    const h = this.me;
    // it falls out of the sky (Heli.fall) and crashes (heliCrash); the respawn
    // countdown starts on impact
    h.dead = true; h.crashed = false; h.hp = 0; h.respawnT = 3.5; h.fallT = 0;
    h.spin = (Math.random() < 0.5 ? -1 : 1) * rand(1.5, 3);
    if (h.passengers) { this.stats.lost += h.passengers; this.msg(`${h.passengers} PASSENGERS LOST`, '#ff6b6b'); }
    h.passengers = 0;
    this.lives--;
    const m = h.mask;
    for (let i = 0; i < m.cells.length; i++) {
      if (!m.cells[i] || Math.random() < 0.9) continue;
      const [x, y] = h.toWorld(...m.cellPos(i));
      const c = m.cellColor(i);
      this.particles.spawn(PK.DEBRIS, x, y, h.vx * 0.5 + rand(-40, 40), h.vy * 0.5 + rand(0, 50), rand(1.5, 3), 1 / RES, c[0], c[1], c[2], 1, 70, 0.3);
    }
    this.explode(h.x, h.y, 1, true);
    if (this.lives <= 0) { this.gameOver = true; this.msg('GAME OVER', '#ff6b6b'); }
    else this.msg('HELICOPTER DOWN', '#ff6b6b');
  }

  // A falling heli (local or remote) hit the ground or a building: fireball,
  // a crater (made by the victim, whose edit peers replay) and a smoking wreck.
  heliCrash(h, cx = h.x, cy = h.y - 4) {
    h.crashed = true; h.vx = h.vy = 0; h.spin = 0;
    this.explode((h.x + cx) / 2, (h.y + cy) / 2, 2, h === this.me);
    this.wrecks.push(new Wreck(this, h));
    while (this.wrecks.length > MAX_WRECKS) this.wrecks.shift().dispose(this.r);
  }

  // friendly: base flak, which only hurts enemies and never the player
  // friendly: base flak, hurts only enemies; hostile: tank shells, spare enemies
  explode(x, y, size, auth, friendly = false, hostile = false) {
    const r = 4 + size * 2.5;
    const P = this.particles;
    P.spawn(PK.SPARK, x, y, 0, 0, 0.15, r * 3, 1, 0.85, 0.5, 1);
    for (let i = 0; i < 25 * size; i++) {
      const a = Math.random() * Math.PI * 2, s = rand(20, 90) * size;
      P.spawn(PK.SPARK, x, y, Math.cos(a) * s, Math.sin(a) * s + 20, rand(0.2, 0.6), rand(1, 2.5), 1, rand(0.4, 0.8), 0.15, 1, 40, 1.5);
    }
    for (let i = 0; i < 10 * size; i++) {
      const v = rand(0.1, 0.25);
      P.spawn(PK.DUST, x + rand(-r, r) * 0.5, y + rand(-r, r) * 0.5, rand(-8, 8), rand(4, 16), rand(1.5, 3), rand(4, 8), v, v * 0.95, v * 0.9, 0.7, -2, 0.5, 3);
    }
    this.sound.explosion(x, y, size);
    this.shake = Math.max(this.shake || 0, size * 0.6 / (1 + Math.hypot(x - this.cam[0], y - this.cam[1]) / 120));
    if (auth) {
      this.terrainDamage(x, y, r, friendly ? 1.2 : 2.2);
      for (const e of this.activeEnts()) {
        if (e.dead || e.type === 'base' || e.type === 'hatch' || friendly && !isEnemy(e) || hostile && isEnemy(e)) continue;
        const d = Math.hypot(e.x - x, e.y - y), reach = r + e.radius * 0.6;
        if (d > reach) continue;
        if (e.type === 'civ' || e.type === 'eng') { if (e.state !== Civ.STATE.GONE && e.state !== Civ.STATE.DEAD) this.hitEntity(e, x, y, 0, 0); continue; }
        if (e.type === 'gun' && e.hp <= 0) continue;
        const k = 1 - d / reach;
        const px = x + (e.x - x) * Math.min(1, (d - e.radius * 0.3) / (d || 1));
        const py = y + (e.y - y) * Math.min(1, (d - e.radius * 0.3) / (d || 1));
        this.hitEntity(e, px, py, 30 * size * k, 2 + size);
      }
    }
    if (!friendly) for (const c of [...this.paraCivs()]) { // blast catches the body or the canopy
      if (Math.hypot(c.x - x, c.y + 3.5 - y) < r + 3.5) this.civHurt(c);
      else if (!c.cut && c.canopyAt(x, y, r)) { c.cut = true; this.msg('PARACHUTE SHREDDED', '#ff6b6b'); }
    }
    const me = this.me, dm = Math.hypot(me.x - x, me.y - y);
    if (!friendly && !me.dead && dm < r + 16) {
      const k = 1 - dm / (r + 16);
      this.damageHeli(me, x + (me.x - x) * 0.6, y + (me.y - y) * 0.6, 2 + size, 18 * size * k);
    }
  }

  // ---------------------------------------------------------------- effects
  onTerrainRemove(cells, cx, cy) {
    const n = cells.length / 3, q = 1 / RES, area = n * q * q; // area in world units
    const step = Math.max(1, Math.floor(n / (45 * RES)));
    let cr = 0, cg = 0, cb = 0, veg = 0;
    for (let i = 0; i < n; i += step) {
      const x = cells[i * 3] + q / 2, y = cells[i * 3 + 1] + q / 2, m = cells[i * 3 + 2], col = MAT_COLOR[m];
      const dx = x - cx, dy = y - cy, d = Math.hypot(dx, dy) || 1;
      const j = rand(0.85, 1.1);
      if (m === MAT.LEAF) { // leaves flutter down
        veg++;
        this.particles.spawn(PK.DEBRIS, x, y, dx / d * rand(4, 18) + rand(-6, 6), Math.abs(dy / d) * rand(4, 16) + rand(2, 10),
          rand(1.5, 3.2), q, col[0] * j, col[1] * j, col[2] * j, 1, 14, 2.6);
        continue;
      }
      if (m === MAT.WOOD) veg++;
      this.particles.spawn(PK.DEBRIS, x, y, dx / d * rand(8, 35) + rand(-8, 8), Math.abs(dy / d) * rand(10, 40) + rand(5, 25),
        rand(0.6, 1.5), q, col[0] * j, col[1] * j, col[2] * j, 1, 70, 0.5);
      cr += col[0]; cg += col[1]; cb += col[2];
    }
    if (veg * step >= n) { this.sound.thud(cx, cy, area / 25); return; } // only foliage: a rustle, no dust cloud
    const k = Math.ceil(n / step);
    const mix = (v, d) => v / k * 0.45 + d * 0.55;
    this.dustPuff(cx, cy, Math.min(14, 2 + area / 4), [mix(cr, 0.7), mix(cg, 0.6), mix(cb, 0.47)]);
    this.sound.thud(cx, cy, area / 5);
  }

  dustPuff(x, y, n, col = [0.66, 0.55, 0.42]) {
    for (let i = 0; i < n; i++) {
      this.particles.spawn(PK.DUST, x + rand(-2, 2), y + rand(-1, 2), rand(-10, 10), rand(2, 12), rand(0.9, 2.2), rand(3, 6),
        col[0], col[1], col[2], rand(0.3, 0.5), -3, 1.2, rand(3, 6));
    }
  }

  // Hot steel sparks: streaks that cool from white to red and bounce. aim: the
  // direction to throw them (a cone of ±SPARK_CONE around it); none: all round.
  sparks(x, y, n, aim = null, speed = 1) {
    const P = this.particles, cone = aim && (aim[0] || aim[1]);
    const base = cone ? Math.atan2(aim[1], aim[0]) : 0, spread = cone ? SPARK_CONE : Math.PI;
    for (let i = 0; i < n; i++) {
      // bias toward the cone's axis: most sparks fly close to it
      const a = base + (Math.random() - Math.random()) * spread, s = rand(50, 170) * speed * (cone ? 1 : 0.7);
      const k = P.spawn(PK.SPARK, x, y, Math.cos(a) * s, Math.sin(a) * s + 8, rand(0.18, 0.65), rand(0.45, 0.95), 1, 1, 1, 1, 150, 0.9);
      if (k >= 0) P.hot[k] = 1;
    }
  }
  // Brief white-hot flash at a steel impact
  flash(x, y, size) {
    this.particles.spawn(PK.SPARK, x, y, 0, 0, 0.06, size, 1, 0.95, 0.8, 0.9);
  }

  // ---------------------------------------------------------------- simulation
  // Chunks whose entities are simulated and drawn: at least 3 either side of
  // the camera, and every chunk an entity seen on screen can belong to (the
  // view plus how far drones roam from home, DRONE_LEASH, plus overshoot).
  activeChunks() {
    const c = Math.floor(this.cam[0] / CW), reach = (this.r?.half?.[0] || 0) + DRONE_LEASH + 30;
    const a = Math.min(c - 3, Math.floor((this.cam[0] - reach) / CW)), b = Math.max(c + 3, Math.floor((this.cam[0] + reach) / CW));
    const out = [];
    for (let i = a; i <= b; i++) out.push(i);
    return out;
  }
  *activeEnts() {
    for (const ci of this.activeChunks()) { const s = this.chunkEnts.get(ci); if (s) yield* s; }
  }

  update(dt, input) {
    this.time += dt;
    [input.mx, input.my] = this.r.screenToWorld(input.sx, input.sy);
    const me = this.me;
    for (const ci of this.activeChunks()) this.spawnChunkEnts(ci);
    this.structs = [];
    for (const e of this.activeEnts()) if (e.solid) this.structs.push(e);
    me.update(dt, this.gameOver ? {} : input);
    input.moved = false;
    for (const h of this.remote.values()) h.follow(dt);
    for (const e of [...this.activeEnts()]) {
      if (this.owns(e.ci)) e.update(dt); else e.follow(dt);
    }
    for (const c of this.homeCivs) c.update(dt);
    this.rotorStrikes();
    for (const w of this.wrecks) w.update(dt);
    this.controlT = (this.controlT || 0) - dt;
    if (this.controlT <= 0) { this.controlT = 0.5; this.trackControl(); }
    this.homeCivs = this.homeCivs.filter((c) => !c.arrived && c.state !== Civ.STATE.DEAD);
    this.updateProjectiles(dt);
    this.particles.update(dt, this.world, this.helis(), (x, y) => this.solidAt(x, y));
    if (this.net) this.netTick(dt);

    // camera
    const tx = me.x + me.facing * 35 + me.vx * 0.6, ty = me.y + 10;
    const k = Math.min(1, dt * 3);
    this.cam[0] += (tx - this.cam[0]) * k;
    this.cam[1] += (ty - this.cam[1]) * k;
    // no ceiling: the view follows the heli as high as thin air lets it climb
    this.cam[1] = Math.max(this.cam[1], this.r.half[1] - 4);
    this.shake = Math.max(0, (this.shake || 0) - dt * 3);
    this.hurtT = Math.max(0, (this.hurtT || 0) - dt);

    this.sound.listen(this.cam[0], this.cam[1], this.r.half[0]);
    this.sound.setRotor(me.crashed ? 0 : clamp(me.rotorSpeed / 40, 0, 1.2), me.rotorSpeed * 0.5, me.x, me.y);
    for (const t of this.toasts) t.t -= dt;
    this.toasts = this.toasts.filter((t) => t.t > 0);
  }

  updateProjectiles(dt) {
    const w = this.world;
    const keep = [];
    for (const p of this.projectiles) {
      p.life -= dt;
      if (p.life <= 0) {
        if (isBase(p.k)) this.explode(p.x, p.y, BURST[p.k], p.auth, true); // time fuse: airburst
        continue;
      }
      const steps = Math.max(1, Math.ceil(Math.hypot(p.vx, p.vy) * dt / 1.2));
      const h = dt / steps;
      let alive = true;
      for (let s = 0; s < steps && alive; s++) {
        p.vy -= p.grav * h;
        p.x += p.vx * h; p.y += p.vy * h;
        if (p.y > WH + 900) { alive = false; break; }
        if (w.solid(p.x, p.y)) { this.impactTerrain(p); alive = false; break; }
        if (p.k === 'b' && isVeg(w.get(p.x, p.y)) && this.vegHit(p, w.get(p.x, p.y))) { alive = false; break; }
        if (isBase(p.k)) { // proximity fuse; bursts (harmlessly to friendlies) on any building
          if (this.structAt(p.x, p.y)) { this.explode(p.x, p.y, BURST[p.k], p.auth, true); alive = false; break; }
          for (const e of this.activeEnts()) {
            if (!isEnemy(e) || Math.hypot(e.x - p.x, e.y - p.y) > 7) continue;
            this.explode(p.x, p.y, BURST[p.k], p.auth, true);
            alive = false; break;
          }
          continue;
        }
        const st = this.structAt(p.x, p.y);
        if (st) { this.impactStruct(p, st); alive = false; break; }
        let para = null;
        for (const c of this.paraCivs()) if (c.hitTest(p.x, p.y)) { para = c; break; }
        if (para) { // local-only civilians: any round seen here can hit them
          if (p.k === 's') this.explode(p.x, p.y, 1.2, p.auth, false, true);
          this.civHurt(para);
          alive = false; break;
        }
        if (p.k === 'b') {
          for (const e of this.activeEnts()) {
            if (e.solid || e.dead && e.type !== 'tank' || !e.hitTest(p.x, p.y)) continue;
            if (p.auth) this.hitEntity(e, p.x, p.y, e.dead ? 0 : p.dmg, 1.3, [p.vx, p.vy]);
            alive = false; break;
          }
        } else {
          for (const hl of this.helis()) {
            if (!hl.hitTest(p.x, p.y)) continue;
            if (hl === this.me) this.damageHeli(hl, p.x, p.y, p.k === 's' ? 2.5 : 1.3, p.dmg, [p.vx, p.vy]);
            else { this.flash(p.x, p.y, 5); this.sparks(p.x, p.y, 14, [-p.vx, -p.vy]); }
            if (p.k === 's') this.explode(p.x, p.y, 1.2, p.auth, false, true);
            alive = false; break;
          }
        }
      }
      if (alive) keep.push(p);
      if (alive && (p.k === 's' || isBase(p.k)) && Math.random() < 0.5) this.particles.spawn(PK.DUST, p.x, p.y, 0, 2, 0.8, 2, 0.6, 0.6, 0.6, 0.35, 0, 0, 3);
    }
    this.projectiles = keep;
  }

  // A projectile met a building. Shells burst on it; bullets chip it (player
  // bullets don't harm the player's own base and guns, they just spark).
  impactStruct(p, st) {
    if (p.k === 's') { this.explode(p.x, p.y, 1.2, p.auth, false, true); return; }
    const own = FRIENDLY[p.k] && st.type !== 'prison';
    if (p.auth) this.hitEntity(st, p.x, p.y, own ? 0 : p.dmg, own ? 0 : 1.3, [p.vx, p.vy]);
  }

  // A bullet in a tree: leaves now and then clip it (it slows, a few leaves
  // go); a trunk often stops it. Vegetation-only edits, so the ground
  // beside a tree isn't chipped. Returns true when the bullet stops.
  vegHit(p, m) {
    if (m === MAT.LEAF) {
      if (Math.random() > 0.08) return false;
      if (p.auth) this.terrainDamage(p.x, p.y, 1, -1.2);
      p.vx *= 0.85; p.vy *= 0.85;
      return false;
    }
    if (Math.random() > 0.4) return false;
    if (p.auth) this.terrainDamage(p.x, p.y, 1.3, -1.4);
    return true;
  }

  impactTerrain(p) {
    if (p.k === 's') { this.explode(p.x, p.y, 1.2, p.auth, false, true); return; }
    if (isBase(p.k)) { this.explode(p.x, p.y, BURST[p.k], p.auth, true); return; }
    if (!p.auth) return; // the authoritative client's edit will arrive with its effects
    const rm = this.terrainDamage(p.x, p.y, 1.6, 1.5);
    if (!rm.length) { // hard rock or concrete deflects it
      this.sparks(p.x, p.y, 4, [-p.vx, -p.vy], 0.7);
      this.dustPuff(p.x, p.y, 2, [0.6, 0.58, 0.55]);
      this.sound.ricochet(p.x, p.y);
    }
  }

  // ---------------------------------------------------------------- networking
  netTick(dt) {
    const net = this.net;
    this.netT -= dt; this.snapT -= dt;
    const c = Math.floor(this.me.x / CW);
    const interest = [c - 2, c - 1, c, c + 1, c + 2];
    const key = interest.join(',');
    if (key !== this.interestKey) { this.interestKey = key; net.send({ t: 'interest', chunks: interest }); }
    if (this.netT <= 0) {
      this.netT = 0.05;
      const s = this.me.netState(); s.r = this.stats.rescued;
      net.send(s);
      if (this.editBuf.length) { net.send({ t: 'edit', list: this.editBuf }); this.editBuf = []; }
    }
    if (this.snapT <= 0) {
      this.snapT = 0.1;
      for (const ci of interest) {
        if (!this.owns(ci)) continue;
        const set = this.chunkEnts.get(ci);
        if (!set || !set.size) continue;
        const e = [];
        for (const ent of set) if (ent.snap) e.push([ent.id, ent.type, ...ent.snap()]);
        net.send({ t: 'ents', ci, e });
      }
    }
  }

  onNet(m) {
    switch (m.t) {
      case 'state': {
        let h = this.remote.get(m.from);
        if (!h) { h = new Heli(this, m.from, m.c ?? 1, true); this.remote.set(m.from, h); }
        h.rescued = m.r || 0;
        h.applyState(m);
        break;
      }
      case 'leave': this.remote.delete(m.id); break;
      case 'edit':
        for (const e of m.list) {
          if (e.length === 3) this.world.fill(e[0], e[1]);
          else this.world.damage(e[0], e[1], e[2], e[3], e[4]);
        }
        break;
      case 'ents': {
        if (this.owns(m.ci)) break;
        const set = this.spawnChunkEnts(m.ci);
        const seen = new Set();
        for (const row of m.e) {
          const [id, type, ...s] = row;
          seen.add(id);
          let e = this.ents.get(id);
          if (!e && type === 'civ') {
            e = new Civ(this, id, m.ci, s[0], s[1], s[4]);
            this.addEnt(e);
          } else if (!e && type === 'eng') {
            e = new Eng(this, id, m.ci, s[0], s[1], s[4], id.split('/')[0]);
            this.addEnt(e);
          }
          if (e) e.applySnap(s);
        }
        for (const e of [...set]) if ((e.type === 'civ' || e.type === 'eng') && !seen.has(e.id)) this.removeEnt(e);
        break;
      }
      case 'hit': {
        this.spawnChunkEnts(m.ci);
        const e = this.ents.get(m.id);
        if (!e) break;
        if (m.civ) { if (this.owns(e.ci)) e.kill(); break; }
        e.mask.removeIndices(m.rm || []);
        const [wx, wy] = e.toWorld(m.lx, m.ly);
        this.materialFx(e, wx, wy, [], m.a === undefined ? null : [Math.cos(m.a), Math.sin(m.a)]);
        if (this.owns(e.ci)) e.damage(m.dmg);
        break;
      }
      case 'shot': this.fireProjectile(m, false); break;
      case 'board': if (m.to === this.net.id) this.boardMe(m.n || 1); break;
      case 'recruit': {
        this.spawnChunkEnts(m.ci);
        const b = this.ents.get(`${m.ci}:0`);
        if (b && b.type === 'base' && this.owns(m.ci)) b.civs++;
        break;
      }
      case 'hmask': {
        const h = this.remote.get(m.from);
        if (!h) break;
        if (m.reset) h.mask.reset();
        if (m.rm) h.mask.removeIndices(m.rm);
        if (m.add) h.mask.restoreIndices(m.add);
        break;
      }
    }
  }

  // ---------------------------------------------------------------- rendering
  render() {
    const r = this.r;
    r.resize();
    const sh = this.shake || 0;
    r.setCamera(this.cam[0] + rand(-sh, sh), this.cam[1] + rand(-sh, sh));
    r.drawSky(this.time);

    const x0 = Math.floor((this.cam[0] - r.half[0]) / CW), x1 = Math.floor((this.cam[0] + r.half[0]) / CW);
    for (let ci = x0; ci <= x1; ci++) {
      const c = this.world.chunk(ci);
      const R = this.world.R;
      if (!c.tex) { c.tex = r.createTexR8(CW * R, WH * R, c.data); c.bgTex = r.createTexR8(CW * R, WH * R, c.bg); c.dirty = false; }
      else if (c.dirty) { r.updateTexR8(c.tex, CW * R, WH * R, c.data); c.dirty = false; }
      r.drawChunk(c.tex, c.bgTex, ci * CW, CW, WH, R);
    }
    for (const c of this.world.chunks.values()) {
      if (c.tex && (c.ci < x0 - 4 || c.ci > x1 + 4)) { r.deleteTex(c.tex); r.deleteTex(c.bgTex); c.tex = c.bgTex = null; }
    }

    const layers = { base: 0, prison: 0, gun: 1, hatch: 1, tank: 2, drone: 3, civ: 4, eng: 4 };
    const ents = [...this.activeEnts()].sort((a, b) => layers[a.type] - layers[b.type]);
    for (const e of ents) e.draw(r);
    for (const c of this.homeCivs) c.draw(r);
    for (const w of this.wrecks) w.draw(r);
    for (const h of this.remote.values()) h.draw(r);
    this.me.draw(r);

    for (const p of this.projectiles) {
      const a = Math.atan2(p.vy, p.vx);
      if (p.k === 's') r.drawRect(p.x, p.y, 2.2, 1.6, a, [0.15, 0.15, 0.12, 1]);
      else if (p.k === 'a') r.drawRect(p.x, p.y, 2.4, 1.2, a, [0.95, 0.75, 0.3, 1]);
      else if (p.k === 'h') r.drawRect(p.x, p.y, 2.8, 1.6, a, [0.85, 0.6, 0.25, 1]);
      else if (p.k === 'e') r.drawRect(p.x, p.y, 3, 0.9, a, [1, 0.35, 0.2, 1]);
      else r.drawRect(p.x, p.y, 4, 0.8, a, [1, 0.92, 0.5, 1]);
    }
    this.particles.draw(r);
  }
}
