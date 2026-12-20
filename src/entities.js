// Gameplay entities. Entities belong to a "home" chunk; in multiplayer the
// chunk's owner simulates them (update) and everyone else interpolates
// snapshots (follow).
import { WH, CW, airDensity, isVeg } from './world.js';
import { RES } from './res.js';
import { clamp, hash1, hash2 } from './util.js';
import {
  makeHeliMask, makeTankMask, makeDroneMask, makePrisonMask, makeHatchMask, makeHangarMask, makeGunMask,
} from './sprites.js';

const GRAV = 55;
const PARA_RANGE = 220;  // parachute drops land within this of a base pad
const PARA_MIN_ALT = 18; // height the chute needs to open
const LIFT_MAX = GRAV * 1.9;
export const DRONE_LEASH = 240; // how far a drone chases from where it spawned
const sign = (v) => (v < 0 ? -1 : 1);

class Ent {
  constructor(g, id, ci, type) {
    this.g = g; this.id = id; this.ci = ci; this.type = type;
    this.x = 0; this.y = 0; this.rot = 0; this.sx = 1;
    this.tx = 0; this.ty = 0;
    this.mask = null; this.hp = 1; this.maxHp = 1; this.dead = false;
    this.radius = 20;
  }
  toLocal(wx, wy) {
    const dx = wx - this.x, dy = wy - this.y;
    const c = Math.cos(-this.rot), s = Math.sin(-this.rot);
    let lx = c * dx - s * dy;
    const ly = s * dx + c * dy;
    lx /= Math.abs(this.sx) < 0.2 ? sign(this.sx) : this.sx;
    return [lx + this.mask.w / 2, ly + this.mask.h / 2];
  }
  toWorld(lx, ly) {
    const px = (lx - this.mask.w / 2) * this.sx, py = ly - this.mask.h / 2;
    const c = Math.cos(this.rot), s = Math.sin(this.rot);
    return [this.x + c * px - s * py, this.y + s * px + c * py];
  }
  hitTest(wx, wy) {
    if (!this.mask || Math.abs(wx - this.x) > this.radius || Math.abs(wy - this.y) > this.radius) return false;
    const [lx, ly] = this.toLocal(wx, wy);
    return this.mask.solidAt(lx, ly);
  }
  damage(n) { this.hp -= n; }
  follow(dt) {
    const k = Math.min(1, dt * 8);
    this.x += (this.tx - this.x) * k; this.y += (this.ty - this.y) * k;
  }
  drawMask(r, tint) {
    const m = this.mask;
    r.drawSprite(m.texture(r), this.x, this.y, m.w, m.h, this.rot, this.sx, tint);
  }
}

// ------------------------------------------------------------------ Heli
export class Heli extends Ent {
  constructor(g, id, colorIdx, remote = false) {
    super(g, id, 0, 'heli');
    this.remote = remote;
    this.color = colorIdx;
    this.mask = makeHeliMask(colorIdx);
    this.radius = 24;
    this.vx = 0; this.vy = 0; this.facing = 1; this.turn = 1;
    this.lift = GRAV; this.hp = 100; this.maxHp = 100;
    this.passengers = 0; this.cap = 16;
    this.grounded = false; this.landed = false;
    this.fireCd = 0; this.rotorPhase = 0; this.rotorSpeed = 0;
    this.respawnT = 0; this.unloadT = 0; this.repairT = 0; this.scrapeT = 0;
    this.name = '';
    this.lastState = 0;
  }

  get skidY() { return this.y - this.mask.h / 2; }

  collide(x, y, rot) {
    const m = this.mask, e = m.edgeCells(), world = this.g.world;
    const c = Math.cos(rot), s = Math.sin(rot), sx = this.turn;
    let n = 0, skid = 0, cx = 0, cy = 0, steel = 0;
    for (let i = 0; i < e.length; i += 4) {
      if (!m.cells[e[i + 2]]) continue;
      const lx = (e[i] - m.w / 2) * sx, ly = e[i + 1] - m.h / 2;
      const wx = x + c * lx - s * ly, wy = y + s * lx + c * ly;
      if (world.solid(wx, wy)) { n++; if (e[i + 3]) skid++; cx += wx; cy += wy; continue; }
      const st = this.g.structAt(wx, wy);
      if (st) { n++; if (e[i + 3]) skid++; cx += wx; cy += wy; if (st.mask.material === 'steel') steel++; }
    }
    // steel: contact cells on a steel building (hangar, gun)
    return { n, skid, steel, cx: n ? cx / n : x, cy: n ? cy / n : y };
  }

  respawn(base) {
    // pad centre, nudged away from the hangar so the airframe clears it
    this.x = (base.padX0 + base.padX1) / 2 - base.side; this.y = base.y + 12;
    this.vx = this.vy = 0; this.rot = 0; this.hp = this.maxHp;
    this.dead = false; this.crashed = false; this.passengers = 0; this.lift = GRAV;
    this.mask.reset();
    this.g.netSend({ t: 'hmask', reset: 1 });
  }

  update(dt, input) {
    const g = this.g, world = g.world;
    this.rotorPhase += dt * this.rotorSpeed;
    if (this.dead) {
      this.rotorSpeed = Math.max(0, this.rotorSpeed - dt * (this.crashed ? 30 : 4));
      if (!this.crashed) { this.fall(dt); return; }
      this.respawnT -= dt;
      if (this.respawnT <= 0 && g.lives > 0) this.respawn(world.nearestBase(this.x));
      return;
    }
    if (input.left) this.facing = -1;
    if (input.right) this.facing = 1;
    // sweeping the mouse across the chopper turns it to face the cursor
    const side = input.mx > this.x + 4 ? 1 : input.mx < this.x - 4 ? -1 : 0;
    if (side) {
      if (input.moved && this.mouseSide && side !== this.mouseSide && !input.left && !input.right) this.facing = side;
      this.mouseSide = side;
    }
    this.turn = clamp(this.turn + sign(this.facing - this.turn) * dt * 7 * (this.turn === this.facing ? 0 : 1), -1, 1);
    this.sx = this.turn;

    // pitch from the mouse: nose points toward the cursor, clamped. With the
    // cursor behind the gun (turned with the keys) the tail points at it
    // instead, so vertical mouse control is inverted.
    const dx = input.mx - this.x, dy = input.my - this.y;
    let target = this.targetRot ?? 0;
    if (Math.hypot(dx, dy) > 12) {
      const fwd = dx * this.facing, a = Math.atan2(dy, Math.abs(fwd));
      target = clamp(fwd < 0 ? -a : a, -0.6, 0.6) * this.facing;
    }
    this.targetRot = target;
    // recently on the ground: keep near level (hysteresis so a skid briefly
    // lifting while pivoting doesn't flip the target back to the cursor)
    this.airT = this.grounded ? 0 : (this.airT || 0) + dt;
    if (this.airT < 0.3) target = clamp(target, -0.12, 0.12);
    const dr = target - this.rot;
    // thin air makes the controls mushier
    const rr = 2.6 * (0.55 + 0.45 * airDensity(this.y));
    const nr = this.rot + clamp(dr, -rr * dt, rr * dt);
    // don't pitch a skid or the tail into the ground (it would pop the heli up)
    if (!this.collide(this.x, this.y, nr).n || this.collide(this.x, this.y, this.rot).n) this.rot = nr;
    else if (Math.abs(nr) < Math.abs(this.rot) && !this.collide(this.x, this.y + 1.5, nr).n) {
      // levelling out on the ground: pivot up onto the skids by the exact amount
      let a = 0, b = 1.5;
      for (let i = 0; i < 8; i++) { const m = (a + b) / 2; if (this.collide(this.x, this.y + m, nr).n) a = m; else b = m; }
      this.y += b; this.rot = nr;
    }

    // collective: hover compensates for tilt and thin air; W/S climb/descend.
    // Thrust scales with air density, so above ~y450 even full collective sinks.
    const rho = airDensity(this.y);
    this.rho = rho;
    const hover = GRAV / Math.max(0.6, Math.cos(this.rot)) / rho;
    let want = Math.min(LIFT_MAX, hover);
    if (input.up) want = LIFT_MAX;
    if (input.down) want = GRAV * 0.3;
    // collective spools down faster than up, so S (or releasing W) drops promptly
    this.lift += (want - this.lift) * Math.min(1, dt * (want < this.lift ? 8 : 5));
    const rs = (this.lift / GRAV) * 34;
    this.rotorSpeed += (rs - this.rotorSpeed) * Math.min(1, dt * (rs < this.rotorSpeed ? 5 : 3));

    const thrust = this.lift * rho;
    // Horizontal performance (acceleration and so top speed) drops steadily
    // with height: thinner air plus a little ground effect near the surface.
    // Strictly decreasing in y, so of two racing helis the lower one is faster.
    const ge = 1 + 0.1 * Math.max(0, 1 - (this.alt || 0) / 30);
    this.hperf = rho * Math.exp(-(this.y - 60) / 1400) * ge;
    this.vx += -Math.sin(this.rot) * thrust * this.hperf * dt;
    this.vy += (Math.cos(this.rot) * thrust - GRAV) * dt;
    this.vx *= 1 - 0.45 * dt;
    this.vy *= 1 - 1.2 * rho * dt;
    if (this.landed && !input.up) { // skids grip: no creeping off roofs
      this.vx *= Math.max(0, 1 - 10 * dt);
      // static friction: thrust tilted by a sloped resting spot used to leave a steady slow slide
      if (Math.abs(this.vx) < 0.5) this.vx = 0;
    }

    this.move(dt);
    this.updateVis();
    this.chopVeg(dt);

    // gun
    this.fireCd -= dt;
    if (input.fire && this.fireCd <= 0) {
      this.fireCd = 0.09;
      const fs = sign(this.turn);
      const [mx, my] = this.toWorld(this.mask.w - 0.5, 2.5);
      const fx = Math.cos(this.rot) * fs, fy = Math.sin(this.rot) * fs;
      const sp = 430;
      g.fireProjectile({ k: 'b', x: mx, y: my, vx: fx * sp + this.vx, vy: fy * sp + this.vy + (Math.random() - 0.5) * 12 });
      g.particles.spawn(2, mx + fx * 2, my + fy * 2, fx * 40, fy * 40, 0.05, 3, 1, 0.8, 0.3, 1);
      g.sound.gun(mx, my);
      this.vx -= fx * 0.6;
    }

    // base: unload passengers and repair
    const base = world.nearestBase(this.x);
    // C: parachute passengers out over a base (one per press, or a stick while held)
    if (input.drop) {
      this.dropT -= dt;
      if (this.dropT <= 0) {
        const why = !this.passengers ? 'NO PASSENGERS' : Math.abs(this.x - (base.padX0 + base.padX1) / 2) > PARA_RANGE ? 'NO BASE IN RANGE'
          : (this.alt || 0) < PARA_MIN_ALT ? 'TOO LOW TO JUMP' : null;
        if (why) { if (!this.dropHeld) g.msg(why, '#ffd166'); this.dropT = 0.5; }
        else { this.dropT = 0.35; this.passengers--; g.paradrop(this, base); }
        this.dropHeld = true;
      }
    } else { this.dropT = 0; this.dropHeld = false; }
    const onPad = this.doorOpen && this.x > base.padX0 - 4 && this.x < base.padX1 + 4 && Math.abs(this.skidY - base.y) < 4;
    this.onPad = onPad;
    if (onPad) {
      this.unloadT -= dt;
      if (this.passengers > 0 && this.unloadT <= 0) {
        this.unloadT = 0.3;
        this.passengers--;
        g.rescued(this, base);
      }
      if (this.landed && this.hp < this.maxHp) {
        this.hp = Math.min(this.maxHp, this.hp + 14 * dt);
        this.repairT -= dt;
        if (this.repairT <= 0) {
          this.repairT = 0.08;
          const back = this.mask.restoreSome(2);
          if (back.length) g.netSend({ t: 'hmask', add: back });
        }
      }
    }
  }

  // Free position between a blocked one and a free one (bisection), so contact
  // settles exactly on the surface instead of popping up in coarse steps.
  _settle(blocked, free, axis) {
    let a = blocked, b = free;
    for (let i = 0; i < 10; i++) {
      const m = (a + b) / 2;
      const hit = axis === 'x' ? this.collide(m, this.y, this.rot) : this.collide(this.x, m, this.rot);
      if (hit.n) a = m; else b = m;
    }
    return b;
  }

  move(dt) {
    const g = this.g;
    let contact = null, impact = 0, landing = 0;
    // horizontal
    const nx = this.x + this.vx * dt;
    if (nx !== this.x) {
      const h = this.collide(nx, this.y, this.rot);
      if (!h.n) this.x = nx;
      else {
        // skids against a slope or a low step: lift over it smoothly
        let up = 0;
        if (h.skid === h.n && !this.collide(nx, this.y + 2.5, this.rot).n) {
          let a = 0, b = 2.5;
          for (let i = 0; i < 8; i++) { const m = (a + b) / 2; if (this.collide(nx, this.y + m, this.rot).n) a = m; else b = m; }
          up = b;
        }
        if (up) { this.x = nx; this.y += up; if (this.vy < 0) this.vy = 0; }
        else {
          if (!this.collide(this.x, this.y, this.rot).n) this.x = this._settle(nx, this.x, 'x');
          contact = h; impact = Math.abs(this.vx);
          this.vx *= -0.15;
        }
      }
    }
    // vertical
    const ny = this.y + this.vy * dt;
    const h = this.collide(this.x, ny, this.rot);
    if (!h.n) this.y = ny;
    else {
      if (!this.collide(this.x, this.y, this.rot).n) this.y = this._settle(ny, this.y, 'y');
      else { // embedded (terrain rebuilt or rotated into us): step out upward
        for (let k = 0.25; k <= 4; k += 0.25) if (!this.collide(this.x, this.y + k, this.rot).n) { this.y += k; break; }
      }
      if (h.skid === h.n && this.vy <= 0) {
        landing = -this.vy;
        this.vy = 0;
        this.vx *= Math.max(0, 1 - 7 * dt);
      } else {
        contact = h; impact = Math.max(impact, Math.abs(this.vy));
        this.vy = impact > 8 ? this.vy * -0.15 : 0; // only a real impact bounces
        if (!this.vy) this.vx *= Math.max(0, 1 - 4 * dt);
      }
    }

    if (landing > 15) {
      const pt = this.toWorld(this.mask.w / 2, 0);
      if (landing > 36) g.damageHeli(this, pt[0], pt[1], 3, (landing - 36) * 1.2);
      g.sound.thud(pt[0], pt[1], 2); g.dustPuff(pt[0], pt[1], 6);
    }
    if (contact) {
      if (impact > 16) {
        g.damageHeli(this, contact.cx, contact.cy, 2, (impact - 16) * 0.7);
        if (g.isLocal(this)) g.terrainDamage(contact.cx, contact.cy, 2.2, 0.9);
      }
      this.scrapeT -= dt;
      if (this.scrapeT <= 0 && impact > 2) {
        this.scrapeT = 0.12;
        const steel = contact.steel > 0; // steel on steel: a real shower
        g.sparks(contact.cx, contact.cy, steel ? 10 + Math.min(12, impact) : 4, steel ? [this.vx, Math.abs(this.vy) * 0.5 + 2] : null, steel ? 0.8 : 0.6);
        g.sound.scratch(contact.cx, contact.cy);
      }
    }
    const below = this.collide(this.x, this.y - 0.4, this.rot);
    // skids grinding along a steel roof: sparks stream off the way we're sliding
    this.grindT = (this.grindT || 0) - dt;
    if (below.steel && Math.abs(this.vx) > 6 && this.grindT <= 0) {
      this.grindT = 0.04;
      g.sparks(below.cx, below.cy, 2 + Math.min(6, Math.abs(this.vx) / 6), [this.vx, Math.abs(this.vx) * 0.25], Math.min(1.2, Math.abs(this.vx) / 40));
      if (Math.random() < 0.3) g.sound.scratch(below.cx, below.cy);
    }
    this.grounded = below.skid > 0;
    this.landed = this.grounded && Math.abs(this.vx) < 5 && Math.abs(this.vy) < 5 && Math.abs(this.rot) < 0.2;
    // Doors work once the skids are within head height of the ground and the
    // heli is steady: civilians can climb in (or hop out) without a full landing.
    const gb = this.g.world.groundBelow(this.x, this.skidY, 1, 12);
    this.clearance = gb === null ? Infinity : this.skidY - gb;
    this.doorOpen = this.landed || (this.clearance <= 6 && Math.abs(this.vx) < 6 && Math.abs(this.vy) < 6 && Math.abs(this.rot) < 0.25);
  }

  // Shot down: no lift, spinning faster as it drops, trailing smoke and fire,
  // until any part of it meets terrain or a building (Game.heliCrash).
  fall(dt) {
    const g = this.g;
    this.fallT = (this.fallT || 0) + dt;
    const rho = airDensity(this.y);
    this.vy -= GRAV * dt;
    this.vx *= 1 - 0.3 * rho * dt; this.vy *= 1 - 0.1 * rho * dt;
    this.spin = clamp((this.spin || 2) * (1 + 0.5 * dt), -7, 7);
    // swept in small steps (body and spin) so it can't tunnel into a ridge
    const steps = Math.max(1, Math.ceil((Math.hypot(this.vx, this.vy) + Math.abs(this.spin) * 20) * dt / 0.8));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      const x = this.x + this.vx * h, y = this.y + this.vy * h, rot = this.rot + this.spin * h;
      const c = this.collide(x, y, rot);
      if (c.n) { g.heliCrash(this, c.cx, c.cy); return; }
      this.x = x; this.y = y; this.rot = rot;
    }
    if (this.fallT > 12 || this.y < -20) { g.heliCrash(this); return; }
    this.burn(dt);
    this.updateVis();
  }

  // smoke and flame pouring from the engine while it falls
  burn(dt) {
    this.burnT = (this.burnT || 0) - dt;
    if (this.burnT > 0) return;
    this.burnT = 0.03;
    const P = this.g.particles, [ex, ey] = this.toWorld(this.mask.w * 0.45, this.mask.h - 3);
    const v = 0.06 + Math.random() * 0.08;
    P.spawn(1, ex + (Math.random() - 0.5) * 3, ey, this.vx * 0.2 + (Math.random() - 0.5) * 6, this.vy * 0.2 + 4, 2.8, 3, v, v, v, 0.75, -1, 0.4, 4);
    for (let i = 0; i < 2; i++) {
      P.spawn(2, ex + (Math.random() - 0.5) * 4, ey + (Math.random() - 0.5) * 3, this.vx * 0.4 + (Math.random() - 0.5) * 12, this.vy * 0.4 + 8 + Math.random() * 10,
        0.15 + Math.random() * 0.2, 1.5 + Math.random() * 2, 1, 0.45 + Math.random() * 0.35, 0.1, 0.9);
    }
  }

  // How far enemies can spot this heli: hugging the ground hides it, height exposes it.
  // Steady level-flight top speed at full pitch here (drag balances thrust):
  // the HUD speed tape marks it, falling as the heli climbs.
  topSpeed() {
    const rho = airDensity(this.y), p = 0.6;
    const ge = 1 + 0.1 * Math.max(0, 1 - (this.alt || 0) / 30);
    const thrust = Math.min(LIFT_MAX, GRAV / Math.cos(p) / rho) * rho;
    return Math.sin(p) * thrust * rho * Math.exp(-(this.y - 60) / 1400) * ge / 0.45;
  }

  // Spinning rotors chop through trees: a few leaves (or a branch) per tick
  // where the main or tail rotor meets vegetation, and the canopy drags a little.
  chopVeg(dt) {
    const w = this.g.world, m = this.mask;
    this.chopT = (this.chopT || 0) - dt;
    if (this.rotorSpeed < 10) return;
    let hit = null, n = 0;
    for (let lx = 0.5; lx <= 45.5; lx += 4.5) {
      const p = this.toWorld(lx, m.h + 0.3);
      if (isVeg(w.get(p[0], p[1]))) { n++; hit ??= p; }
    }
    const t = this.toWorld(1, m.h - 4);
    if (isVeg(w.get(t[0], t[1]))) { n++; hit ??= t; }
    if (!hit) return;
    this.vx *= 1 - Math.min(0.5, n * 0.25 * dt);
    this.vy *= 1 - Math.min(0.5, n * 0.25 * dt);
    if (this.chopT > 0) return;
    this.chopT = 0.07;
    this.g.terrainDamage(hit[0], hit[1], 2.2, -2.5);
  }

  // Height needed to arrest the current descent with full collective: the
  // lift's spool-up lag, then braking at what thrust exceeds gravity here.
  // The HUD warns when the ground is closer than this.
  stopDistance() {
    const sink = Math.max(0, -this.vy);
    const a = LIFT_MAX * airDensity(this.y) * Math.cos(this.rot) - GRAV;
    return a < 1 ? Infinity : sink * 0.25 + sink * sink / (2 * a);
  }

  updateVis() {
    this.alt = Math.max(0, this.y - this.g.world.heightAt(this.x));
    this.vis = clamp(0.6 + this.alt / 150, 0.6, 3);
  }

  netState() {
    return {
      t: 'state', x: +this.x.toFixed(2), y: +this.y.toFixed(2), vx: +this.vx.toFixed(2), vy: +this.vy.toFixed(2),
      rot: +this.rot.toFixed(3), turn: +this.turn.toFixed(2), f: this.facing, hp: Math.round(this.hp),
      p: this.passengers, l: this.landed ? 1 : 0, o: this.doorOpen ? 1 : 0, d: this.dead ? 1 : 0, w: this.crashed ? 1 : 0, rs: Math.round(this.rotorSpeed), c: this.color, n: this.name,
    };
  }

  applyState(s) {
    if (!this.lastState) { this.x = s.x; this.y = s.y; }
    this.tx = s.x; this.ty = s.y; this.vx = s.vx; this.vy = s.vy;
    this.trot = s.rot; this.turn = s.turn; this.facing = s.f; this.hp = s.hp;
    this.sx = this.turn;
    if (s.d && !this.dead && this.lastState) this.g.explode(this.x, this.y, 1, false);
    if (!s.d && this.dead) { this.x = s.x; this.y = s.y; this.rot = s.rot; this.crashed = false; }
    if (s.d && s.w && !this.crashed) { // joined after the crash: no wreck, just don't draw it
      if (this.lastState) { this.x = s.x; this.y = s.y; this.rot = s.rot; this.dead = true; this.g.heliCrash(this); } else this.crashed = true;
    }
    this.passengers = s.p; this.landed = !!s.l; this.doorOpen = !!s.o; this.dead = !!s.d; this.rotorSpeed = s.rs; this.name = s.n || '';
    this.stateAge = 0; this.lastState = performance.now();
  }

  follow(dt) {
    this.stateAge = (this.stateAge || 0) + dt;
    const ex = this.tx + this.vx * this.stateAge, ey = this.ty + this.vy * this.stateAge;
    const k = Math.min(1, dt * 10);
    this.x += (ex - this.x) * k; this.y += (ey - this.y) * k;
    this.rot += ((this.trot || 0) - this.rot) * k;
    this.rotorPhase += dt * this.rotorSpeed;
    if (this.dead && !this.crashed) this.burn(dt);
    this.updateVis();
  }

  draw(r) {
    if (this.crashed) return; // the wreck (Game.wrecks) stands in for it
    const m = this.mask;
    this.drawMask(r, this.dead ? [0.6, 0.55, 0.5, 1] : undefined);
    // door open at head height
    if (this.doorOpen && !this.dead) {
      const [dx, dy] = this.toWorld(m.w * 0.55, 4.5);
      r.drawRect(dx, dy, 4, 4, this.rot, [0.05, 0.05, 0.05, 0.9]);
    }
    // main rotor (perspective-foreshortened blade + blur disc)
    const [rx, ry] = this.toWorld(22.5, m.h + 0.3);
    const bw = 4 + 44 * Math.abs(Math.cos(this.rotorPhase));
    r.drawRect(rx, ry, 46, 0.8, this.rot, [0.15, 0.15, 0.15, Math.min(0.35, this.rotorSpeed / 80)]);
    r.drawRect(rx, ry, bw, 1.2, this.rot, [0.12, 0.12, 0.12, 0.9]);
    // tail rotor
    const [tx, ty] = this.toWorld(1, m.h - 4);
    r.drawRect(tx, ty, 1.2, 8, this.rotorPhase * 1.7, [0.15, 0.15, 0.15, 0.8]);
  }
}

// ------------------------------------------------------------------ Wreck
// A crashed heli: a charred copy of its mask (keeping the holes it was shot
// full of) that tips onto its skids or its back, settles into the crater and
// smokes, heavily at first, thinning over a few minutes. Local presentation
// only: each client makes its own when it sees the heli crash.
const WRECK_FIRE = 25, WRECK_SMOKE = 150, WRECK_WISP = 300; // seconds
export class Wreck {
  constructor(g, h) {
    this.g = g; this.type = 'wreck';
    const m = this.mask = makeHeliMask(h.color);
    const rm = [];
    for (let i = 0; i < m.cells.length; i++) if (m.cells[i] && !h.mask.cells[i]) rm.push(i);
    m.removeIndices(rm);
    for (let i = 0; i < m.cells.length; i++) if (m.cells[i]) m.scorch[i] = 110 + Math.random() * 145;
    m.rebuild();
    this.x = h.x; this.y = h.y; this.rot = h.rot; this.sx = this.turn = h.turn || 1;
    // come to rest on the skids or upside down, whichever is nearer, a little askew
    const a = Math.atan2(Math.sin(h.rot), Math.cos(h.rot));
    this.baseRot = h.rot - a + (Math.abs(a) > Math.PI / 2 ? sign(a) * Math.PI : 0);
    this.restRot = this.baseRot + (Math.random() - 0.5) * 0.5;
    this.vy = 0; this.age = 0; this.smokeT = 0; this.fireT = 0;
  }
  collide(x, y, rot) { return Heli.prototype.collide.call(this, x, y, rot); }
  update(dt) {
    const g = this.g;
    this.age += dt;
    this.rot += clamp(this.restRot - this.rot, -3 * dt, 3 * dt);
    // settle: drop until resting on terrain or a roof (the crater opens under it)
    const rest = this.collide(this.x, this.y - 0.5, this.rot);
    if (rest.n) {
      this.vy = 0;
      // held up only at one end (a roof edge, a crater lip): slide off that way
      const off = this.x - rest.cx, settled = Math.abs(this.rot - this.restRot) < 0.01;
      // A tip or slide that reverses direction has found the balance point
      // (each step moves the contact centroid across the centre, so it would
      // rock or shuffle back and forth forever): stay put until it next falls.
      let tipped = false;
      if (settled && !this.balanced && Math.abs(off) > 2 && Math.abs(off) <= this.mask.w * 0.25) {
        // resting on one end: tip the unsupported end down onto the slope (to 0.6 rad off level)
        const d = sign(off), rot = this.rot - d * 1.2 * dt;
        if (this.tipDir && d !== this.tipDir) this.balanced = true;
        else if (Math.abs(rot - this.baseRot) < 0.6 && this.collide(this.x, this.y, rot).n <= rest.n + 2) { this.rot = this.restRot = rot; tipped = true; this.tipDir = d; }
      }
      // overhanging a roof edge or crater lip, or teetering steeply on a
      // corner: slide off it (toward the heavy side, else the low end), for a
      // few seconds only so it doesn't creep down every slope
      const tilt = this.rot - this.baseRot;
      const dir = this.balanced ? 0 : Math.abs(off) > this.mask.w * 0.25 ? sign(off) : !tipped && settled && Math.abs(tilt) > 0.3 && this.age < 8 ? -sign(tilt) : 0;
      if (dir && this.slideDir && dir !== this.slideDir) this.balanced = true;
      else if (dir) {
        const nx = this.x + dir * 35 * dt;
        if (this.collide(nx, this.y, this.rot).n <= this.collide(this.x, this.y, this.rot).n) { this.x = nx; this.slideDir = dir; }
      }
    } else {
      this.balanced = false; this.tipDir = this.slideDir = 0; // dropping: settle afresh where it lands
      this.vy -= GRAV * dt;
      const steps = Math.max(1, Math.ceil(Math.abs(this.vy) * dt / 0.5));
      for (let i = 0; i < steps; i++) {
        const y = this.y + this.vy * dt / steps;
        if (this.collide(this.x, y, this.rot).n) { this.vy = 0; break; }
        this.y = y;
      }
      if (this.y < -50) this.y = -50;
    }
    if (Math.abs(this.x - g.cam[0]) > g.r.half[0] + 250 || this.age > WRECK_WISP) return; // off screen: save the particles
    const k = this.age < WRECK_FIRE ? 1 : Math.max(0, 1 - (this.age - WRECK_FIRE) / (WRECK_SMOKE - WRECK_FIRE));
    this.smokeT -= dt;
    if (this.smokeT <= 0) {
      this.smokeT = k > 0 ? 0.05 + (1 - k) * 0.2 : 0.6; // after WRECK_SMOKE only thin wisps
      const v = 0.05 + (1 - k) * 0.25 + Math.random() * 0.08;
      const [sx, sy] = this.spot();
      g.particles.spawn(1, sx, sy + 2, 2 + (Math.random() - 0.5) * 4, 7 + Math.random() * 5, 3 + k * 2, 3 + k * 2, v, v * 0.97, v * 0.95, 0.25 + k * 0.5, -1.5, 0.2, 2 + k * 2.5);
    }
    if (this.age < WRECK_FIRE + 10) {
      this.fireT -= dt;
      if (this.fireT <= 0) {
        this.fireT = 0.02 + Math.max(0, this.age - WRECK_FIRE) * 0.02; // the fire dies down
        const [fx, fy] = this.spot();
        g.particles.spawn(2, fx, fy, (Math.random() - 0.5) * 6, 10 + Math.random() * 14, 0.2 + Math.random() * 0.3, 1.5 + Math.random() * 2.5, 1, 0.35 + Math.random() * 0.4, 0.08, 0.85);
        if (Math.random() < 0.05) g.sparks(fx, fy, 1, [0, 1], 0.4);
      }
    }
  }
  // a random point on what's left of the wreck
  spot() {
    const m = this.mask;
    for (let t = 0; t < 8; t++) {
      const i = Math.random() * m.cells.length | 0;
      if (m.cells[i]) { const [lx, ly] = m.cellPos(i); return Heli.prototype.toWorld.call(this, lx, ly); }
    }
    return [this.x, this.y];
  }
  draw(r) {
    const m = this.mask;
    r.drawSprite(m.texture(r), this.x, this.y, m.w, m.h, this.rot, this.sx, [0.55, 0.5, 0.46, 1]);
  }
  dispose(r) { if (this.mask.tex) r.deleteTex(this.mask.tex); }
}

// ------------------------------------------------------------------ ground walker
function walk(e, dx, dt, maxStep) {
  const w = e.g.world, q = 1 / RES; // terrain cell size in world units
  const snapUp = (y) => (Math.floor(y * RES) + 1) * q;
  if (!w.solid(e.x, e.y - q / 2)) {
    e.vy = (e.vy || 0) - 80 * dt;
    e.y += e.vy * dt;
    if (w.solid(e.x, e.y)) {
      let k = 0;
      while (w.solid(e.x, e.y) && k++ < 12 * RES) e.y = snapUp(e.y);
      const fall = e.vy; e.vy = 0;
      return fall < -45 ? 'hardland' : 'land';
    }
    if (e.y < -10) return 'void';
    return 'air';
  }
  e.vy = 0;
  if (w.solid(e.x, e.y)) e.y = snapUp(e.y); // embedded: pop up
  if (!dx) return 'idle';
  const nx = e.x + dx;
  for (let k = 0; k <= maxStep * RES; k++) {
    const y = e.y + k * q;
    if (!w.solid(nx, y) && !w.solid(nx, y + 2)) {
      e.x = nx; e.y = Math.floor(y * RES) * q;
      // follow downslopes smoothly
      for (let d = 0; d < 3 * RES && !w.solid(e.x, e.y - q / 2); d++) e.y -= q;
      return 'moved';
    }
  }
  return 'blocked';
}

// Civilian locomotion: walk, and when a wall, crater side or rubble face is
// too tall to step over, scramble up it (up to 12 units, the most they survive
// falling back from) unless something is overhead. Civilians with somewhere to
// be (dig=true) who still can't get past (ceiling, or taller than a climb)
// dig through: small terrain edits at body height in front of them, made by
// the chunk owner and replayed by peers like any other edit.
const CLIMB_MAX = 12;
const WANDER = 20; // how far idle civilians amble from where they settled
const WANDER_DRIFT = 10; // how far each wander pick leans toward the nearest base
const DROP_MAX = 6; // deeper drops are climbed down, not jumped
function stride(e, dx, dt, dig = false) {
  const g = e.g, w = g.world;
  if (e.digT > 0) {
    e.digT -= dt; e.digTick = (e.digTick || 0) - dt;
    if (e.digTick <= 0 && dx) {
      e.digTick = 0.3;
      const f = sign(dx);
      // cut a stair: clear from step height (3) to above the head, leaving
      // the bottom as a step walk() can climb; repeated, it climbs out of pits
      for (const [ox, oy] of [[1, 4.3], [2.6, 4.3], [1, 7.2], [2.6, 7.2]]) g.terrainDamage(e.x + f * ox, e.y + oy, 1.6, 3);
      g.sound.tool(e.x, e.y);
    }
    const res = walk(e, dx, dt, 3);
    if (res === 'moved') e.digT = 0;
    return res === 'moved' ? res : 'dig';
  }
  if (e.climbing) {
    const capped = e.y - e.climbFrom > CLIMB_MAX, ceiling = w.solid(e.x, e.y + 7.5);
    if (!dx || capped || ceiling) {
      e.climbing = false;
      if (dig && dx) { e.digT = 3; e.digTick = 0; }
      return walk(e, 0, dt, 0);
    }
    e.y += 12 * (e.pace || 1) * dt; e.vy = 0;
    const nx = e.x + sign(dx) * 0.8;
    if (!w.solid(nx, e.y) && !w.solid(nx, e.y + 2)) { e.x = nx; e.climbing = false; }
    return 'climb';
  }
  if (e.lowering) { // climbing down a drop, hand over hand
    const gy = w.groundBelow(e.x, e.y, 0, 300);
    if (gy === null) e.lowering = false;
    else {
      e.y = Math.max(gy, e.y - 12 * (e.pace || 1) * dt); e.vy = 0;
      if (e.y <= gy) e.lowering = false;
      return 'climb';
    }
  }
  // a drop taller than a stair ahead: climb down it rather than jump
  if (dx && w.solid(e.x, e.y - 0.5 / RES)) {
    const nx = e.x + dx;
    if (!w.solid(nx, e.y) && !w.solid(nx, e.y + 2)) {
      const gy = w.groundBelow(nx, e.y, 0, 300);
      if (gy !== null && e.y - gy > DROP_MAX) { e.x = nx; e.lowering = true; e.vy = 0; return 'climb'; }
    }
  }
  const res = walk(e, dx, dt, 3);
  if (res === 'blocked') {
    e.blockT = (e.blockT || 0) + dt;
    if (e.blockT > 0.2) {
      e.blockT = 0;
      if (w.solid(e.x, e.y + 7.5) && dig) { e.digT = 3; e.digTick = 0; } // no headroom to climb: dig
      else { e.climbing = true; e.climbFrom = e.y; }
    }
  } else e.blockT = 0;
  return res;
}

// ------------------------------------------------------------------ Tank
const TANK_PATROL = 60; // idle tanks roam this far either side of home
const TANK_LEASH = 140; // idle tanks turn back past this (engaged: per role)
const TANK_HOP = 25; // a relocation moves at least this far
const TANK_GAP = 22; // a parked tank this close to another moves away; spots are picked apart
// roles, seeded per tank: range band from the target, rounds per firing position,
// drive speed, leash. Line tanks hold for 3-5 rounds then move; snipers hang
// back and fire longer from each spot; rushers close in and move often.
const TANK_ROLES = {
  line: { near: 50, far: 115, shots: [3, 5], speed: 1, leash: 140 },
  sniper: { near: 150, far: 220, shots: [5, 7], speed: 0.7, leash: 200 },
  rusher: { near: 30, far: 65, shots: [2, 3], speed: 1.35, leash: 160 },
};
const tankRole = (x) => { const h = hash1(x | 0, 11); return h < 0.5 ? 'line' : h < 0.75 ? 'sniper' : 'rusher'; };
const TANK_RELOAD_K = 1.5; // tanks reload slower than the base rate: a group against one heli stays survivable (guns' HE reload still follows tankReload)
const TANK_QUIET = 6; // s without a shot before giving up a position

export class Tank extends Ent {
  constructor(g, id, ci, x) {
    super(g, id, ci, 'tank');
    this.mask = makeTankMask(hash1(x | 0, 3) * 1000 | 0);
    this.radius = 14;
    this.x = this.tx = x; this.homeX = x;
    const gy = g.world.groundBelow(x, 250, 0, 250) ?? 100;
    this.y = this.ty = gy + this.mask.h / 2 - 1;
    this.hp = this.maxHp = 60 + Math.min(60, g.world.difficulty(x) * 8);
    this.facing = -1; this.sx = -1;
    this.aim = Math.PI * 0.75; this.reload = 2 + hash1(x | 0, 9) * 2;
    this.feetY = gy; this.vy = 0;
    this.smokeT = 0;
    // movement: an idle patrol goal; engaged, hold a firing position for
    // `shots` rounds, then relocate (`moving`) to a fresh one; a short reverse
    // when the tracks stall against a wall
    this.goalX = x; this.goalT = 0; this.moving = false;
    this.role = tankRole(x); this.R = TANK_ROLES[this.role];
    this.shots = this.rollShots(); this.quietT = 0; this.crowdT = hash1(x | 0, 12);
    this.stuckT = 0; this.backT = 0; this.backDir = 0;
    // walls stalled on recently, per side (x, seconds left): no goals past them for a while
    this.wallL = 0; this.wallLT = 0; this.wallR = 0; this.wallRT = 0;
  }
  get pivot() { return this.toWorld(this.mask.w / 2, this.mask.h - 1.5); }

  rollShots() { const [a, b] = this.R.shots; return a + Math.floor(Math.random() * (b - a + 1)); }

  // where the other live tanks are parked, or heading to (one passing by doesn't count)
  tankSpots() {
    const out = [];
    for (const e of this.g.activeEnts()) if (e !== this && e.type === 'tank' && !e.dead) out.push(e.moving ? e.goalX : e.x);
    return out;
  }

  // pick a new firing position: a range in this role's band, on our side of
  // the target, at least TANK_HOP away, inside the leash, and the candidate
  // farthest from the other tanks so a group spreads out instead of bunching
  relocate(t) {
    const r = Math.random, R = this.R, side = sign(this.x - t.x) || 1, others = this.tankSpots();
    let lo = this.homeX - R.leash, hi = this.homeX + R.leash;
    if (this.wallLT > 0) lo = Math.max(lo, this.wallL);
    if (this.wallRT > 0) hi = Math.min(hi, this.wallR);
    lo = Math.min(lo, this.x); hi = Math.max(hi, this.x);
    // boxed in between walls (a dip it can't climb out of): keep firing from here
    if (hi - lo < TANK_HOP) { this.shots = this.rollShots(); this.quietT = 0; return; }
    let best = null, bestScore = -Infinity;
    for (let i = 0; i < 10; i++) {
      // the odd rusher swings past to the target's other side
      const sd = this.role === 'rusher' && r() < 0.3 ? -side : side;
      const b0 = t.x + sd * R.near, b1 = t.x + sd * R.far;
      let a = Math.max(Math.min(b0, b1), lo), b = Math.min(Math.max(b0, b1), hi);
      // band out of reach (leash, wall): use the reachable 60 nearest it
      if (a > b) { if (Math.min(b0, b1) > hi) { b = hi; a = Math.max(lo, hi - 60); } else { a = lo; b = Math.min(hi, lo + 60); } }
      let gx = a + r() * (b - a);
      if (Math.abs(gx - this.x) < TANK_HOP) gx = clamp(this.x + (r() < 0.5 ? -1 : 1) * (TANK_HOP + r() * 20), lo, hi);
      const gap = others.reduce((m, o) => Math.min(m, Math.abs(o - gx)), 999);
      const score = Math.min(gap, 60) + (Math.abs(gx - this.x) >= TANK_HOP ? 20 : 0) + r() * 5;
      if (score > bestScore) { bestScore = score; best = gx; }
    }
    this.goalX = best; this.goalT = 4 + Math.abs(best - this.x) / (9 * R.speed); this.moving = true;
  }

  crowded() { return this.tankSpots().some((o) => Math.abs(o - this.x) < TANK_GAP); }

  // driving direction (-1..1) toward the current goal
  drive(t, dt) {
    const r = Math.random;
    this.wallLT -= dt; this.wallRT -= dt;
    if (this.backT > 0) { this.backT -= dt; return this.backDir; }
    let dx = 0;
    if (t) {
      if (!this.moving) {
        // parked: fire `shots` rounds from here; move on once they're spent,
        // or when no shot has been possible for a while (out of range, no arc)
        this.quietT += dt;
        let go = this.shots <= 0 || this.quietT > TANK_QUIET;
        if (!go && (this.crowdT -= dt) <= 0) { this.crowdT = 0.5; go = this.crowded(); }
        if (go) this.relocate(t);
      }
      if (this.moving) {
        if (Math.abs(this.goalX - this.x) < 3 || (this.goalT -= dt) <= 0) {
          this.moving = false; this.shots = this.rollShots(); this.quietT = 0; this.crowdT = 0.5;
        } else dx = this.R.speed * sign(this.goalX - this.x);
      }
    } else {
      this.moving = false; this.quietT = 0;
      // patrol around home, mostly parked
      if ((this.goalT -= dt) <= 0 || Math.abs(this.goalX - this.x) < 3) {
        this.goalT = 6 + r() * 8;
        this.goalX = r() < 0.5 ? this.x : this.homeX + (r() - 0.5) * 2 * TANK_PATROL;
      }
      if (Math.abs(this.goalX - this.x) >= 3) dx = 0.6 * sign(this.goalX - this.x);
    }
    // leashed: drive back toward home instead of freezing at the limit
    const away = this.x - this.homeX;
    if (Math.abs(away) > (t ? this.R.leash : TANK_LEASH) && sign(dx) === sign(away)) dx = -sign(away) * Math.abs(dx || 1);
    return dx;
  }

  update(dt) {
    const g = this.g, w = g.world;
    if (this.dead) { this.smoke(dt); this.settle(dt); return; }
    if (this.hp <= 0) {
      this.dead = true;
      this.mask.maxRemove = 1; // a wreck can be shot apart
      g.explode(this.x, this.y, 1.6, true);
      return;
    }
    const t = g.nearestTarget(this.x, this.y, 300);
    const dx = this.drive(t, dt);
    if (!t && dx) this.facing = sign(dx);
    if (t) {
      const ddx = t.x - this.x;
      this.facing = sign(ddx);
      // ballistic aim
      const v = 150, gr = 40;
      const tt = Math.abs(ddx) / (v * 0.7);
      const px = t.x + t.vx * tt * 0.7 - this.pivot[0], py = t.y + t.vy * tt * 0.3 - this.pivot[1];
      const X = Math.abs(px), disc = v ** 4 - gr * (gr * X * X + 2 * py * v * v);
      if (disc >= 0) {
        const a = Math.atan((v * v - Math.sqrt(disc)) / (gr * X));
        const goal = px >= 0 ? a : Math.PI - a;
        this.aim += clamp(goal - this.aim, -1.5 * dt, 1.5 * dt);
        this.reload -= dt;
        if (!this.moving && this.reload <= 0 && Math.abs(goal - this.aim) < 0.1 && Math.hypot(px, py) < 260) {
          this.reload = TANK_RELOAD_K * tankReload(w.difficulty(this.x)) + Math.random();
          this.shots--; this.quietT = 0;
          const [bx, by] = this.pivot;
          const cx = Math.cos(this.aim), cy = Math.sin(this.aim);
          g.fireProjectile({ k: 's', x: bx + cx * 9, y: by + cy * 9, vx: cx * v, vy: cy * v });
          g.sound.shellFire(bx, by);
          g.dustPuff(bx + cx * 10, by + cy * 10, 3, [0.7, 0.7, 0.68]);
        }
      }
    }
    this.sx += clamp(-this.facing - this.sx, -dt * 4, dt * 4);
    this.feetY = this.y - this.mask.h / 2 + 1;
    const feet = { g, x: this.x, y: this.feetY, vy: this.vy };
    // buildings are solid to tracks too: stop at the front bumper, not inside
    const fx = this.x + sign(dx) * (this.mask.w / 2 + 1);
    const wall = dx && [2, 6, 10].some((h) => g.structAt(fx, this.feetY + h));
    let res = walk(feet, wall ? 0 : dx * 9 * dt, dt, 3);
    if (wall && res === 'idle') res = 'blocked';
    // stalled against a wall or crater side: back off, then try again
    this.stuckT = res === 'blocked' ? this.stuckT + dt : Math.max(0, this.stuckT - dt);
    if (this.stuckT > 0.8) {
      if (dx > 0) { this.wallR = this.x; this.wallRT = 20; } else { this.wallL = this.x; this.wallLT = 20; }
      this.stuckT = 0; this.backDir = -sign(dx); this.backT = 1 + Math.random() * 1.5;
      this.goalT = 0; this.moving = false; this.quietT = TANK_QUIET; // pick a new spot after backing off
    }
    this.x = feet.x; this.vy = feet.vy;
    this.y = feet.y + this.mask.h / 2 - 1;
    const gl = w.groundBelow(this.x - 8, feet.y, 4, 8) ?? feet.y, gr2 = w.groundBelow(this.x + 8, feet.y, 4, 8) ?? feet.y;
    this.rot += (clamp(Math.atan2(gr2 - gl, 16), -0.45, 0.45) - this.rot) * Math.min(1, dt * 4);
    this.tx = this.x; this.ty = this.y;
  }

  settle(dt) {
    const feet = { g: this.g, x: this.x, y: this.y - this.mask.h / 2 + 1, vy: this.vy };
    walk(feet, 0, dt, 0);
    this.vy = feet.vy; this.y = feet.y + this.mask.h / 2 - 1;
  }

  smoke(dt) {
    this.smokeT -= dt;
    if (this.smokeT <= 0) {
      this.smokeT = 0.15;
      const v = 0.12 + Math.random() * 0.1;
      this.g.particles.spawn(1, this.x + (Math.random() - 0.5) * 8, this.y + 4, (Math.random() - 0.5) * 3, 6 + Math.random() * 4, 2.5, 3, v, v, v, 0.5, -1, 0.2, 2.5);
    }
  }

  follow(dt) { super.follow(dt); if (this.dead) this.smoke(dt); }

  snap() { return [+this.x.toFixed(1), +this.y.toFixed(1), +this.rot.toFixed(2), this.facing, +this.aim.toFixed(2), Math.round(this.hp), this.dead ? 1 : 0]; }
  applySnap(s) {
    [this.tx, this.ty, this.rot, this.facing, this.aim, this.hp] = s;
    this.sx = -this.facing;
    if (s[6] && !this.dead) { this.dead = true; this.mask.maxRemove = 1; this.g.explode(this.tx, this.ty, 1.6, false); }
  }

  draw(r) {
    const tint = this.dead ? [0.35, 0.33, 0.3, 1] : undefined;
    const [px, py] = this.pivot;
    const cx = Math.cos(this.aim), cy = Math.sin(this.aim);
    r.drawRect(px + cx * 5, py + cy * 5, 11, 1.6, this.aim, this.dead ? [0.15, 0.15, 0.13, 1] : [0.25, 0.22, 0.16, 1]);
    this.drawMask(r, tint);
  }
}

// ------------------------------------------------------------------ Drone
export class Drone extends Ent {
  constructor(g, id, ci, x) {
    super(g, id, ci, 'drone');
    this.mask = makeDroneMask(hash1(x | 0, 4) * 1000 | 0);
    this.radius = 10;
    this.x = this.tx = x; this.homeX = x;
    this.y = this.ty = Math.min(WH - 30, g.world.heightAt(x) + 60);
    this.vx = 0; this.vy = 0; this.hp = this.maxHp = 24;
    this.reload = 2; this.bob = hash1(x | 0, 1) * 6;
  }
  update(dt) {
    const g = this.g;
    if (this.dead) return;
    if (this.hp <= 0) { this.dead = true; g.explode(this.x, this.y, 1, true); return; }
    this.bob += dt;
    const t = g.nearestTarget(this.x, this.y, 320);
    let gx = this.homeX + Math.sin(this.bob * 0.4) * 40, gy = g.world.heightAt(this.x) + 55;
    if (t) {
      const side = sign(this.x - t.x);
      gx = t.x + side * 75; gy = t.y + 25 + Math.sin(this.bob) * 8;
      // leashed to home: Game.activeChunks only covers DRONE_LEASH past the view,
      // and a drone dragged further would freeze unseen (still on the radar)
      gx = clamp(gx, this.homeX - DRONE_LEASH, this.homeX + DRONE_LEASH);
      this.reload -= dt;
      if (this.reload <= 0 && Math.hypot(t.x - this.x, t.y - this.y) < 200) {
        this.reload = Math.max(0.9, 1.8 - g.world.difficulty(this.x) * 0.1);
        const a = Math.atan2(t.y - this.y, t.x - this.x) + (Math.random() - 0.5) * 0.12;
        g.fireProjectile({ k: 'e', x: this.x + Math.cos(a) * 6, y: this.y - 2, vx: Math.cos(a) * 210, vy: Math.sin(a) * 210 });
        g.sound.droneGun(this.x, this.y);
      }
    }
    // thrust is 1.5x its weight at sea level: it can't hold altitude once air
    // density drops below 2/3 (around y330), so climbing high shakes drones off
    const rho = airDensity(this.y), upMax = 60 * (1.5 * rho - 1) / 0.5;
    this.vx += clamp((gx - this.x) * 1.2 - this.vx, -60 * dt, 60 * dt);
    this.vy += Math.min(upMax * dt, Math.max(-60 * dt, (gy - this.y) * 1.5 - this.vy));
    this.vx *= 1 - 0.5 * rho * dt; this.vy *= 1 - 0.8 * rho * dt; // air drag
    this.x += this.vx * dt; this.y += this.vy * dt;
    if (g.world.solid(this.x, this.y - 3)) { this.y += 1; this.vy = Math.abs(this.vy); }
    this.rot = clamp(-this.vx * 0.006, -0.3, 0.3);
    this.tx = this.x; this.ty = this.y;
  }
  snap() { return [+this.x.toFixed(1), +this.y.toFixed(1), +this.vx.toFixed(1), Math.round(this.hp), this.dead ? 1 : 0]; }
  applySnap(s) {
    [this.tx, this.ty, this.vx, this.hp] = s;
    this.rot = clamp(-this.vx * 0.006, -0.3, 0.3);
    if (s[4] && !this.dead) { this.dead = true; this.g.explode(this.tx, this.ty, 1, false); }
  }
  draw(r) {
    if (this.dead) return;
    this.drawMask(r);
    const ph = performance.now() / 30;
    for (const lx of [3, 13]) {
      const [px, py] = this.toWorld(lx, this.mask.h + 0.4);
      r.drawRect(px, py, 2 + 5 * Math.abs(Math.cos(ph + lx)), 0.7, this.rot, [0.1, 0.1, 0.1, 0.8]);
    }
  }
}

// ------------------------------------------------------------------ Prison
export class Prison extends Ent {
  constructor(g, id, ci, f) {
    super(g, id, ci, 'prison');
    this.mask = makePrisonMask(hash1(f.x0, 5) * 1000 | 0);
    this.radius = 30; this.solid = true;
    this.x = this.tx = (f.x0 + f.x1) / 2; this.y = this.ty = f.h + 1 + this.mask.h / 2;
    this.hp = this.maxHp = 70;
    this.breached = false;
    this.total = 6 + Math.floor(hash1(f.x0, 6) * 9);
    this.released = 0; this.releaseT = 0;
  }
  update(dt) {
    if (!this.breached && this.hp <= this.maxHp * 0.6) this.breach();
    if (this.breached && this.released < this.total) {
      this.releaseT -= dt;
      if (this.releaseT <= 0) {
        this.releaseT = 0.45;
        this.released++;
        this.g.spawnCiv(this, this.x + (Math.random() - 0.5) * 4, this.y - this.mask.h / 2);
      }
    }
  }
  breach() {
    this.breached = true;
    this.mask.removeIndices(this.mask.indicesInRect(21, 0, 27, 10));
    if (this.g.owns(this.ci)) this.g.msg('PRISON BREACHED', '#ffd166');
    this.g.dustPuff(this.x, this.y - 8, 12, [0.6, 0.5, 0.42]);
    this.g.sound.thud(this.x, this.y, 6);
  }
  follow() {}
  snap() { return [Math.round(this.hp), this.breached ? 1 : 0, this.released]; }
  applySnap(s) {
    this.hp = s[0]; this.released = s[2];
    if (s[1] && !this.breached) this.breach();
  }
  draw(r) { this.drawMask(r); }
}

// ------------------------------------------------------------------ Hatch
export class Hatch extends Ent {
  constructor(g, id, ci, f) {
    super(g, id, ci, 'hatch');
    this.mask = makeHatchMask(hash1(f.x0, 7) * 1000 | 0);
    this.radius = 8;
    this.x0 = f.x0; this.groundY = f.h + 1;
    this.x = this.tx = (f.x0 + f.x1) / 2; this.y = this.ty = f.h + 2;
    this.open = 0; this.total = 3 + Math.floor(hash1(f.x0, 8) * 5);
    this.released = 0; this.releaseT = 1; this.topen = 0;
  }
  update(dt) {
    const near = this.g.nearestHeli(this.x, this.y, 150);
    const want = near && this.released < this.total ? 1 : 0;
    this.open = clamp(this.open + (want ? dt : -dt), 0, 1);
    if (this.open >= 1 && this.released < this.total) {
      this.releaseT -= dt;
      if (this.releaseT <= 0) {
        this.releaseT = 0.8; this.released++;
        this.g.spawnCiv(this, this.x + 2, this.groundY);
      }
    }
  }
  follow(dt) { this.open = clamp(this.open + (this.topen - this.open) * Math.min(1, dt * 6), 0, 1); }
  snap() { return [+this.open.toFixed(2), this.released]; }
  applySnap(s) { this.topen = s[0]; this.released = s[1]; }
  // Lid hinges at its left edge
  get lidRot() { return this.open * 1.9; }
  hitTest(wx, wy) {
    if (Math.abs(wx - this.x) > 8 || Math.abs(wy - this.y) > 12) return false;
    return this.open < 0.5 && Math.abs(wy - this.y) < 1.2;
  }
  draw(r) {
    const m = this.mask;
    const hx = this.x0, hy = this.y;
    const a = this.lidRot;
    const cx = hx + Math.cos(a) * m.w / 2, cy = hy + Math.sin(a) * m.w / 2;
    if (this.open > 0) r.drawRect(this.x, this.y - 1, m.w - 1, 2, 0, [0.04, 0.04, 0.04, 1]);
    r.drawSprite(m.texture(r), cx, cy, m.w, m.h, a, 1);
  }
}

// ------------------------------------------------------------------ Civilian
const CIV = { OUT: 0, IDLE: 1, RUN: 2, GONE: 3, DEAD: 4, HOME: 5, PARA: 6 };
export class Civ extends Ent {
  constructor(g, id, ci, x, y, shirt) {
    super(g, id, ci, 'civ');
    this.x = this.tx = x; this.y = this.ty = y;
    this.shirt = shirt; this.state = CIV.OUT; this.facing = 1;
    this.walkT = 0; this.vy = 0; this.deadT = 0;
    this.outX = x + (hash2(x | 0, y | 0, 3) - 0.5) * 30;
    this.homeX = this.outX;
    this.radius = 4;
    // individual gait from the id (same on every peer): 0.8x..1.2x speed
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
    this.pace = 0.8 + hash1(h, 21) * 0.4;
    this.rs = (Math.abs(h) % 2147483646) + 1; // wander rng state
    this.wanderX = null; this.wanderT = 0.5 + hash1(h, 22) * 3;
  }
  rnd() { this.rs = (this.rs * 16807) % 2147483647; return this.rs / 2147483647; }
  // Dropped over a base: a short free fall, then the canopy opens, slows the
  // descent and steers for the landing pad (the hangar roof is no place to
  // land). On the ground they walk in like any unloaded passenger.
  parachute(dt) {
    const w = this.g.world;
    this.paraT += dt;
    const open = this.paraT > 0.45 && !this.cut;
    if (open) {
      // ~2:1 glide: sinks at 9, steers up to 18 across, easing in over the pad
      this.vy += (-9 - this.vy) * Math.min(1, dt * 3);
      const want = clamp((this.landX - this.x) * 0.9, -18, 18);
      this.vx += (want - this.vx) * Math.min(1, dt * 2);
    } else { this.vy -= 80 * dt; this.vx *= 1 - 0.5 * dt; }
    this.chute = this.cut ? 0 : Math.min(1, Math.max(0, (this.paraT - 0.45) / 0.35));
    this.sway = Math.sin(this.paraT * 1.7 + this.pace * 9) * 0.12 * this.chute;
    const ny = this.y + this.vy * dt, nx = this.x + this.vx * dt;
    if (Math.abs(this.vx) > 0.5) this.facing = sign(this.vx);
    const ground = (x, y) => w.solid(x, y) || !!this.g.structAt(x, y);
    if (!ground(nx, this.y)) this.x = nx; else this.vx = 0;
    if (ground(this.x, ny)) { // touchdown: settle on the surface and walk in
      let k = 0;
      this.y = Math.max(ny, this.y - 1);
      while (ground(this.x, this.y) && k++ < 40) this.y += 1 / RES;
      this.y = Math.floor(this.y * RES) / RES;
      const fall = -this.vy;
      this.vx = this.vy = 0; this.chute = 0; this.state = CIV.HOME;
      this.g.sound.thud(this.x, this.y, fall > 30 ? 1 : 0.3);
      if (fall > 30) this.g.civHurt(this, 'CIVILIAN FELL'); // chute shredded: no soft landing
      return;
    }
    this.y = ny;
    if (this.y < -10) this.kill();
  }
  // Idle amble: short walks to random spots near home with pauses between,
  // each pick leaning toward the nearest base; where a walk ends becomes the
  // new home, so free civilians drift toward the hangar until they're close
  // enough to walk in (hangarNear). Walks toward the base climb walls and
  // climb down drops like purposeful walking; walks away only step onto
  // ground within a stair-step. A walk that stalls for 8 s just ends.
  wander(dt) {
    if (this.wanderX === null) {
      this.wanderT -= dt;
      if (this.wanderT <= 0) {
        const b = this.g.world.nearestBase(this.homeX), door = b.door;
        const toward = sign(door - this.homeX);
        this.wanderX = this.homeX + (this.rnd() * 2 - 1) * WANDER + toward * Math.min(WANDER_DRIFT, Math.abs(door - this.homeX));
        this.wanderBase = sign(this.wanderX - this.x) === toward;
        this.legT = 0;
      }
      return 0;
    }
    this.legT += dt;
    const d = this.wanderX - this.x, dir = sign(d);
    const ahead = this.wanderBase ? true : this.g.world.groundBelow(this.x + dir * 2, this.y, 3, 4) !== null;
    if (Math.abs(d) < 0.8 || !ahead || this.legT > 8) {
      if (Math.abs(d) < 0.8 || this.wanderBase) this.homeX = this.x; // settle where the walk ended
      this.wanderX = null; this.wanderT = 1.5 + this.rnd() * 4;
      return 0;
    }
    this.facing = dir;
    return dir * 5.5 * this.pace;
  }
  hitTest(wx, wy) { return this.state !== CIV.DEAD && Math.abs(wx - this.x) < 1.6 && wy >= this.y && wy <= this.y + 7; }
  // Open canopy (drawChute's dome), for rotor strikes and blasts
  canopyAt(wx, wy, pad = 0) {
    if (this.state !== CIV.PARA || this.chute <= 0) return false;
    const k = this.chute, cx = this.x + Math.sin(this.sway) * 9 * k, top = this.y + 7 + 9 * k;
    return Math.abs(wx - cx) <= 6.5 * k + pad && wy >= top - 1 - pad && wy <= top + 2.2 * k + 1 + pad;
  }
  kill() {
    if (this.state === CIV.DEAD) return;
    this.state = CIV.DEAD; this.deadT = 5;
    this.g.civLost(this);
  }
  update(dt) {
    const g = this.g;
    this.walkT += dt;
    if (this.state === CIV.DEAD) { this.deadT -= dt; walk(this, 0, dt, 0); if (this.deadT <= 0) g.removeEnt(this); return; }
    if (this.state === CIV.GONE) return;
    if (this.state === CIV.PARA) { this.parachute(dt); return; }
    if (this.state === CIV.HOME) {
      const d = this.targetX - this.x;
      this.facing = sign(d);
      stride(this, sign(d) * 14 * this.pace * dt, dt, true);
      if (Math.abs(d) < 1.5) { this.arrived = true; g.civHome(this); }
      return;
    }
    // crushed by a descending heli
    for (const h of g.helis()) {
      if (h.dead || h.vy > -8) continue;
      if (Math.abs(h.x - this.x) < 15 && this.y + 6 > h.skidY && this.y < h.skidY + 1) { g.civCrushed(this, h); return; }
    }
    let dx = 0;
    const t = g.nearestLandedHeli(this.x, this.y);
    if (!t && this.ladder) { // heli left while we were on the wall: climb back down
      if (!g.world.solid(this.x, this.y - 0.5)) { this.y = Math.max(this.y - 14 * dt, g.world.groundBelow(this.x, this.y, 0, 60) ?? 0); this.vy = 0; this.tx = this.x; this.ty = this.y; return; }
      this.ladder = false;
    }
    if (t) {
      this.state = CIV.RUN;
      const d = t.x - this.x, up = t.skidY - this.y;
      this.facing = sign(d);
      dx = sign(d) * 17 * this.pace;
      if (Math.abs(d) < (this.ladder ? 3 : 2.5) && up <= 7) { this.ladder = false; g.board(this, t); return; }
      if (Math.abs(d) < 3 && up > 7) { // heli parked on a roof: climb the building to it
        this.ladder = true; this.y += 14 * this.pace * dt; this.vy = 0;
        this.moving = true; this.tx = this.x; this.ty = this.y;
        return;
      }
    } else if ((this.shelter = g.hangarNear(this.x, this.y))) {
      // a hangar in reach: walk straight in
      this.state = CIV.RUN;
      const d = this.shelter.x - this.x;
      this.facing = sign(d);
      dx = sign(d) * 15 * this.pace;
      if (Math.abs(d) < 1.5) { g.civShelter(this, this.shelter.index); return; }
    } else if (this.state === CIV.OUT) {
      const d = this.outX - this.x;
      dx = sign(d) * 10 * this.pace; this.facing = sign(d);
      if (Math.abs(d) < 1) this.state = CIV.IDLE;
    } else {
      this.state = CIV.IDLE;
      const near = g.nearestHeli(this.x, this.y, 240);
      if (near) { this.facing = sign(near.x - this.x); this.wanderX = null; } // stop and watch
      else dx = this.wander(dt);
    }
    const res = stride(this, dx * dt, dt, this.state === CIV.RUN || this.state === CIV.OUT);
    if (res === 'hardland' || res === 'void') this.kill();
    this.moving = res === 'moved' || res === 'dig';
    this.tx = this.x; this.ty = this.y;
  }
  follow(dt) {
    const mx = Math.abs(this.tx - this.x) > 0.05;
    if (mx) this.facing = sign(this.tx - this.x);
    this.moving = mx && this.state !== CIV.DEAD;
    this.walkT += dt;
    super.follow(dt);
  }
  snap() { return [+this.x.toFixed(1), +this.y.toFixed(1), this.state, this.facing, this.shirt]; }
  applySnap(s) {
    this.tx = s[0]; this.ty = s[1]; this.facing = s[3];
    if (s[2] === CIV.DEAD && this.state !== CIV.DEAD) { this.state = CIV.DEAD; this.deadT = 5; this.g.civLost(this); }
    else this.state = s[2];
  }
  draw(r) {
    const frames = this.g.civMasks[this.shirt % this.g.civMasks.length];
    if (this.state === CIV.DEAD) {
      const m = frames[0];
      r.drawSprite(m.texture(r), this.x, this.y + 1.5, m.w, m.h, Math.PI / 2, 1, [0.7, 0.6, 0.6, Math.min(1, this.deadT)]);
      return;
    }
    if (this.state === CIV.PARA && this.chute > 0) this.drawChute(r);
    let f = 0;
    if (this.state === CIV.PARA) f = this.chute > 0 ? 2 : 0; // hands up on the risers
    else if (this.climbing || this.ladder || this.lowering) f = Math.floor(this.walkT * 6 * this.pace) % 2 ? 2 : 0; // hand over hand
    else if (this.moving) f = Math.floor(this.walkT * (this.state === CIV.IDLE ? 5 : 8) * this.pace) % 2;
    else if (this.state === CIV.IDLE && this.g.nearestHeli(this.x, this.y, 240)) f = Math.floor(this.walkT * 3) % 2 ? 2 : 0;
    const m = frames[f];
    r.drawSprite(m.texture(r), this.x, this.y + m.h / 2, m.w, m.h, 0, this.facing);
  }
}
Civ.prototype.drawChute = function (r) {
  const k = this.chute, top = this.y + 7 + 9 * k, cx = this.x + Math.sin(this.sway) * 9 * k, half = 6.5 * k;
  const col = [[0.92, 0.9, 0.82, 1], [0.85, 0.42, 0.25, 1]];
  for (let i = 0; i < 6; i++) { // canopy: six panels in a shallow dome
    const u = (i + 0.5) / 6 * 2 - 1, px = cx + u * half, py = top + (1 - u * u) * 2.2 * k;
    r.drawRect(px, py, half / 3 + 0.3, 1.6, -u * 0.45 + this.sway, col[i % 2]);
  }
  for (const s of [-1, 1]) { // shroud lines from the canopy edges to the shoulders
    const ax = cx + s * half, ay = top - 0.4, bx = this.x, by = this.y + 5.6;
    r.drawRect((ax + bx) / 2, (ay + by) / 2, Math.hypot(ax - bx, ay - by), 0.3, Math.atan2(ay - by, ax - bx), [0.2, 0.2, 0.2, 0.8]);
  }
};
Civ.STATE = CIV;

// ------------------------------------------------------------------ Base
// Hangar + pad. Rescued civilians live here as engineers: the base sends them
// out to build/repair its two artillery emplacements and rebuild cratered
// ground in its chunk. Simulated by the chunk owner like any other entity.
export class Base extends Ent {
  constructor(g, id, ci, f) {
    super(g, id, ci, 'base');
    this.f = f;
    this.mask = makeHangarMask();
    this.x = f.door; this.y = f.h + 1 + this.mask.h / 2;
    this.radius = 18; this.solid = true;
    this.index = g.world.baseIndexAt(ci);
    this.idle = this.index === 0 ? 2 : 0; // engineers in the hangar
    this.roster = this.idle;              // engineers living here, in or out
    this.civs = 0;                        // rescued civilians sheltering inside
    this.hired = 0; this.scanT = 1;
  }
  // Held while anyone lives here: sheltering civilians or engineers (in or out).
  get controlled() { return this.civs + this.roster > 0; }
  get doorX() { return this.x; }
  damage() {} // armoured: chips and scorches but never falls
  crew() {
    const out = [];
    for (const e of this.g.chunkEnts.get(this.ci) || []) if (e.type === 'eng' && e.baseId === this.id && e.state !== CIV.DEAD) out.push(e);
    return out;
  }
  guns() { return [...(this.g.chunkEnts.get(this.ci) || [])].filter((e) => e.type === 'gun'); }

  update(dt) {
    this.scanT -= dt;
    if (this.scanT > 0 || !this.idle && !this.civs) return;
    this.scanT = 0.6;
    const crew = this.crew();
    if (crew.length >= 4) return;
    const job = this.nextJob(null, crew);
    if (!job) return;
    if (!this.idle) { // a sheltering civilian volunteers as an engineer
      if (this.roster >= Base.MAX_ENG) return;
      this.civs--; this.roster++; this.idle++;
    }
    this.idle--;
    const e = new Eng(this.g, `${this.id}/e${this.hired++}`, this.ci, this.doorX, this.f.h + 1, this.hired % 4, this.id);
    e.job = job;
    this.g.addEnt(e);
  }

  // Artillery first (at most two engineers each), then the nearest unclaimed crater.
  nextJob(self, crew = this.crew()) {
    const from = self ? self.x : this.doorX;
    const claimed = (pred) => crew.filter((c) => c !== self && c.job && pred(c.job)).length;
    let best = null;
    for (const gun of this.guns()) {
      if (gun.hp >= gun.maxHp || claimed((j) => j.k === 'gun' && j.id === gun.id) >= 2) continue;
      const d = Math.abs(gun.x - from);
      if (!best || d < best.d) best = { k: 'gun', id: gun.id, x: gun.x, d };
    }
    if (best) return best;
    const x0 = this.ci * CW, cells = this.g.world.damagedCells(x0, x0 + CW - 1, CW * RES);
    for (let i = 0; i < cells.length; i += 2) {
      const x = cells[i], d = Math.abs(x - from);
      if (!this.g.canFill(x, cells[i + 1]) || claimed((j) => j.k === 'dirt' && Math.abs(j.x - x) < 10)) continue;
      if (!best || d < best.d) best = { k: 'dirt', x, d };
    }
    return best;
  }

  follow() {}
  snap() { return [this.idle, this.roster, this.civs]; }
  applySnap(s) { [this.idle, this.roster, this.civs] = s; }
  draw(r) {
    const f = this.f;
    this.drawMask(r);
    // pad markings
    const px0 = f.padX0, px1 = f.padX1, cx = (px0 + px1) / 2, y = f.h + 0.5;
    for (let x = px0 + 2; x < px1; x += 8) r.drawRect(x + 2, y, 4, 1, 0, [0.95, 0.85, 0.3, 1]);
    r.drawRect(cx, y, 8, 1, 0, [1, 1, 1, 1]);
    // flag pole
    const fx = f.flagX;
    r.drawRect(fx, y + 14, 0.8, 28, 0, [0.3, 0.3, 0.3, 1]);
    const wave = Math.sin(performance.now() / 300) * 0.08;
    r.drawRect(fx + 4.5, y + 25, 8, 5, wave, [0.85, 0.85, 0.82, 1]);
    r.drawRect(fx + 4.5, y + 25, 3, 3, wave, [0.8, 0.2, 0.18, 1]);
  }
}

Base.MAX_ENG = 6;

// ------------------------------------------------------------------ Gun
// Base artillery. Starts as a blueprint; engineers build it up (hp 0 -> max),
// then it lobs proximity/time-fused flak at drones and tanks. Destroyed guns
// fall back to a blueprint and need rebuilding.
const GUN_HP = 80, GUN_HP_PER = 8, GUN_HP_MAX = 60; // like tanks: 60 + 8/difficulty step, capped
const GUN_RELOAD = 1.1; // flak
// Tank reload at a difficulty (plus up to 1 s random), and the base gun's HE
// reload as a fixed share of it, so the duel stays even as both scale up.
export const tankReload = (diff) => Math.max(1.6, 3.6 - diff * 0.3);
const heReload = (diff) => Math.min(3.2, 0.83 * (tankReload(diff) + 0.5));
const GUN_DEPRESS = 0.35; // radians below horizontal the barrel can aim
const GUN_V = 230, GUN_G = 30, GUN_RANGE = 280; // full-charge muzzle speed, flak gravity (PROJ.a), reach
// [muzzle speed, -1 flat / +1 lofted], tried in order from flattest to most lofted
// then fixed elevations (rad) with the charge solved per shot: short lobs over
// a hangar whose fixed-charge solutions climb near vertical and fly too long
const GUN_ARCS = [[230, -1], [170, -1], [125, -1], [95, -1], [75, -1], [75, 1], [95, 1], [125, 1], [0, 0.8], [0, 0.95], [0, 1.1], [0, 1.25]];
export class Gun extends Ent {
  constructor(g, id, ci, f) {
    super(g, id, ci, 'gun');
    this.mask = makeGunMask(hash1(f.x0, 12) * 1000 | 0);
    this.radius = 12; this.solid = true;
    this.x = this.tx = (f.x0 + f.x1) / 2; this.y = this.ty = f.h + 1 + this.mask.h / 2;
    this.vx = 0; this.vy = 0;
    // armour grows with distance from home, as tanks' does
    this.hp = 0; this.maxHp = GUN_HP + Math.min(GUN_HP_MAX, g.world.difficulty(this.x) * GUN_HP_PER); this.online = false;
    this.aim = f.slot ? Math.PI * 0.62 : Math.PI * 0.38; this.reload = 1;
    this.syncBuild();
  }
  get pivot() { return this.toWorld(this.mask.w / 2, this.mask.h - 1.5); }
  // Unbuilt: only the concrete pad (bottom row); it rises row by row as built.
  syncBuild() { this.mask.setBuild(this.online ? 1 : this.hp / this.maxHp); }
  hitTest(wx, wy) {
    if (this.hp <= 0 || !super.hitTest(wx, wy)) return false;
    return this.toLocal(wx, wy)[1] < Math.max(1, this.mask.buildLevel * this.mask.h);
  }
  repair(n) {
    this.hp = Math.min(this.maxHp, this.hp + n);
    if (this.mask.removed && Math.random() < 0.3) this.mask.restoreSome(1);
    if (!this.online && this.hp >= this.maxHp) {
      this.online = true;
      this.g.msg('ARTILLERY ONLINE', '#9be564');
    }
    this.syncBuild();
  }
  damage(n) {
    if (this.hp <= 0) return;
    this.hp -= n;
    if (this.hp > 0) { this.syncBuild(); return; }
    this.hp = 0;
    const was = this.online;
    this.online = false;
    this.mask.reset();
    this.syncBuild();
    if (was) { this.g.explode(this.x, this.y, 1.3, true); this.g.msg('ARTILLERY DESTROYED', '#ff6b6b'); }
  }
  update(dt) {
    if (!this.online) return;
    const g = this.g;
    this.reload -= dt;
    this.planT = (this.planT || 0) - dt;
    if (this.planT <= 0) { this.planT = 0.2; this.shot = this.plan(); }
    const s = this.shot;
    if (!s) { this.aim += clamp(Math.PI / 2 - this.aim, -0.5 * dt, 0.5 * dt); return; }
    const [bx, by] = this.pivot;
    this.aim += clamp(s.goal - this.aim, -2 * dt, 2 * dt);
    if (this.reload <= 0 && Math.abs(s.goal - this.aim) < 0.05) {
      const he = s.target.type === 'tank'; // HE for armour, flak for drones
      this.reload = (he ? heReload(g.world.difficulty(this.x)) : GUN_RELOAD) + Math.random() * 0.3;
      const cx = Math.cos(this.aim), cy = Math.sin(this.aim);
      g.fireProjectile({ k: he ? 'h' : 'a', x: bx + cx * 12, y: by + cy * 12, vx: cx * s.v, vy: cy * s.v, fuse: s.fuse + 0.06 });
      g.sound.cannon(bx, by);
      g.dustPuff(bx + cx * 13, by + cy * 13, 3, [0.72, 0.72, 0.7]);
    }
  }
  // Pick a shot that will get there: for each enemy in range (nearest first,
  // drones before tanks), try arcs from flattest to most lofted (full charge
  // flat, reduced charges flat, then the lofted solutions), leading the target
  // by each arc's flight time, and trace the shell's path against terrain and
  // buildings. The first clear arc wins; with none, hold fire rather than
  // shell a hillside or a prison.
  plan() {
    const g = this.g, [bx, by] = this.pivot, gr = GUN_G;
    const foes = [];
    for (const e of g.activeEnts()) {
      if (e.dead || (e.type !== 'tank' && e.type !== 'drone')) continue;
      const d = Math.hypot(e.x - this.x, e.y - this.y) * (e.type === 'drone' ? 0.8 : 1);
      if (d < GUN_RANGE) foes.push([d, e]);
    }
    foes.sort((p, q) => p[0] - q[0]);
    for (const [, t] of foes.slice(0, 4)) {
      for (const [v0, hi] of GUN_ARCS) {
        let v = v0 || 60, T = Math.hypot(t.x - bx, t.y - by) / v, goal = 0, px = 0, py = 0, ok = false;
        for (let it = 0; it < 3; it++) { // lead depends on this arc's flight time
          px = t.x + (t.vx || 0) * T - bx; py = t.y + (t.vy || 0) * T - by;
          const X = Math.max(1, Math.abs(px));
          let a = hi;
          if (v0) {
            const disc = v ** 4 - gr * (gr * X * X + 2 * py * v * v);
            if (disc < 0) { ok = false; break; }
            a = Math.atan((v * v + hi * Math.sqrt(disc)) / (gr * X));
          } else { // fixed elevation: the charge that lands it there
            const den = 2 * Math.cos(a) ** 2 * (X * Math.tan(a) - py);
            if (den <= 0) { ok = false; break; }
            v = Math.sqrt(gr * X * X / den);
            if (v > GUN_V) { ok = false; break; }
          }
          goal = px >= 0 ? a : Math.PI - a;
          T = X / (v * Math.cos(a));
          ok = goal >= -GUN_DEPRESS && goal <= Math.PI + GUN_DEPRESS; // may fire downhill
        }
        if (!ok) continue;
        if (this.nearFriends(bx + px, by + py)) break; // this target: don't crater ground people stand on
        if (T < 4.5 && this.clear(bx, by, goal, v, T, px, py)) return { goal, v, fuse: T, target: t, high: !v0 || hi > 0 || v < GUN_V };
      }
    }
    return null;
  }
  // Civilians or engineers within a burst's cratering reach of the aim point.
  nearFriends(x, y) {
    for (const e of this.g.activeEnts()) {
      if ((e.type === 'civ' || e.type === 'eng') && e.state !== CIV.GONE && e.state !== CIV.DEAD && Math.hypot(e.x - x, e.y - y) < 16) return true;
    }
    return false;
  }
  // Trace the arc from the muzzle until the shell is within proximity-fuse
  // range of the aim point; any terrain or building on the way blocks it.
  clear(bx, by, a, v, T, px, py) {
    const g = this.g, c = Math.cos(a), s = Math.sin(a), step = 1.2 / v;
    for (let t = 12 / v; t < T; t += step) {
      const x = c * v * t, y = s * v * t - 0.5 * GUN_G * t * t;
      const miss = Math.hypot(x - px, y - py);
      if (miss < 6) return true;
      if (g.solidAt(bx + x, by + y)) return miss < 9; // bursting on cover right by the target still catches it
    }
    return true;
  }
  follow() {}
  snap() { return [Math.round(this.hp * 10) / 10, this.online ? 1 : 0, +this.aim.toFixed(2)]; }
  applySnap(s) {
    if (this.online && !s[1] && s[0] <= 0) { this.g.explode(this.x, this.y, 1.3, false); this.mask.reset(); }
    [this.hp, , this.aim] = s;
    this.online = !!s[1];
    if (this.online && this.hp >= this.maxHp && this.mask.removed) this.mask.reset();
    this.syncBuild();
  }
  draw(r) {
    if (this.mask.buildLevel > 0.75) {
      const [px, py] = this.pivot, cx = Math.cos(this.aim), cy = Math.sin(this.aim);
      r.drawRect(px + cx * 6, py + cy * 6, 13, 1.8, this.aim, [0.2, 0.22, 0.2, 1]);
    }
    this.drawMask(r);
  }
}

// ------------------------------------------------------------------ Engineer
// A rescued civilian working for a base: walks to a job, builds or repairs,
// asks the base for the next job, and walks home when there is none.
const ENG = { GO: 10, WORK: 11, BACK: 12 };
export class Eng extends Civ {
  constructor(g, id, ci, x, y, shirt, baseId) {
    super(g, id, ci, x, y, shirt);
    this.type = 'eng'; this.baseId = baseId;
    this.state = ENG.GO; this.job = null;
    this.workT = 0; this.jobT = 0; this.stuckT = 0; this.idleT = 0;
  }
  kill() {
    if (this.state === CIV.DEAD) return;
    this.state = CIV.DEAD; this.deadT = 5;
    const b = this.g.ents.get(this.baseId);
    if (b) b.roster = Math.max(0, b.roster - 1);
    this.g.msg('ENGINEER KILLED', '#ff6b6b');
  }
  update(dt) {
    const g = this.g;
    this.walkT += dt;
    if (this.state === CIV.DEAD) { this.deadT -= dt; walk(this, 0, dt, 0); if (this.deadT <= 0) g.removeEnt(this); return; }
    const base = g.ents.get(this.baseId);
    if (!base) { g.removeEnt(this); return; }
    if (this.state !== ENG.BACK && !this.job) {
      this.jobT -= dt;
      if (this.jobT <= 0) { this.jobT = 0.6; this.job = base.nextJob(this); if (!this.job) this.idleT += 0.6; }
      if (!this.job && this.idleT > 2) this.state = ENG.BACK;
    }
    let dx = 0;
    if (this.state === ENG.BACK) {
      const d = base.doorX - this.x;
      if (Math.abs(d) < 1.5) { base.idle++; g.removeEnt(this); return; }
      dx = sign(d) * 14 * this.pace; this.facing = sign(d);
    } else if (this.job) {
      this.idleT = 0;
      const d = this.job.x - this.x, reach = this.job.k === 'gun' ? 9 : 3;
      // stuck for 8 s (digging hasn't got them through): work from where they are
      if (Math.abs(d) > reach && this.stuckT < 8) { this.state = ENG.GO; dx = sign(d) * 13 * this.pace; this.facing = sign(d); }
      else { this.state = ENG.WORK; this.facing = sign(d || 1); this.work(dt, Math.abs(d) > reach); }
    }
    const res = stride(this, dx * dt, dt, true);
    if (res === 'blocked' || res === 'climb' || res === 'dig') this.stuckT += dt; else if (res === 'moved') this.stuckT = 0;
    if (res === 'hardland' || res === 'void') this.kill();
    this.moving = res === 'moved';
    this.tx = this.x; this.ty = this.y;
  }
  work(dt, stuck) {
    const g = this.g;
    this.workT -= dt;
    if (this.workT > 0) return;
    this.workT = 0.12;
    // rebuild the lowest missing cell within arm's reach; when stuck on the way
    // to a gun, this also fills in the hole that's in the way
    if (this.job.k === 'dirt' || stuck) {
      // one world-unit cell's worth per tick at any resolution
      const cells = g.world.damagedCells(this.x - 5, this.x + 5, 11 * RES);
      let n = 0;
      for (let i = 0; i < cells.length && n < RES * RES; i += 2) if (g.terrainFill(cells[i], cells[i + 1])) n++;
      if (n) return;
      if (this.job.k === 'dirt') { this.job = null; this.stuckT = 0; return; }
    }
    const gun = g.ents.get(this.job.id);
    if (!gun || gun.hp >= gun.maxHp) { this.job = null; return; }
    gun.repair(0.75); // ~6 hp/s: one engineer builds a fresh emplacement in ~13 s
    if (Math.random() < 0.2) { g.sparks(gun.x + (Math.random() - 0.5) * 10, gun.y + 1, 2, null, 0.4); g.sound.tool(gun.x, gun.y); }
  }
  applySnap(s) {
    this.tx = s[0]; this.ty = s[1]; this.facing = s[3];
    if (s[2] === CIV.DEAD && this.state !== CIV.DEAD) this.deadT = 5;
    this.state = s[2];
  }
  draw(r) {
    if (this.state === CIV.DEAD) { super.draw(r); return; }
    const frames = this.g.civMasks[this.shirt % this.g.civMasks.length];
    let f = 0;
    if (this.moving) f = Math.floor(this.walkT * 8) % 2;
    else if (this.state === ENG.WORK) f = Math.floor(this.walkT * 5) % 2 ? 2 : 0;
    const m = frames[f];
    r.drawSprite(m.texture(r), this.x, this.y + m.h / 2, m.w, m.h, 0, this.facing);
    r.drawRect(this.x, this.y + 7.1, 3.4, 1, 0, [0.95, 0.78, 0.15, 1]); // hard hat
  }
}
