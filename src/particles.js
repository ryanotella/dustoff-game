// Ephemeral particles: debris (square cells), dust/smoke (soft, alpha),
// sparks/fire (additive). Debris collides with terrain, rests on what's under
// it and falls again if that goes; it never hangs in mid-air. Hot sparks
// (steel on steel) draw as short streaks along their motion and cool from
// white through yellow and orange to red; they bounce off terrain and buildings.
// Dust is budgeted and drawn through a density-capped pass (Renderer.beginDust)
// so overlapping puffs thin the view instead of stacking into an opaque wall.

export const PK = { DEBRIS: 0, DUST: 1, SPARK: 2 };
const TRAIL = 3;        // extra points drawn behind a hot spark
const TRAIL_T = 0.035;  // streak length, in seconds of travel

// Cooling ramp for hot sparks, t = remaining life fraction (1 = fresh)
function heat(t) {
  if (t > 0.75) return [1, 1, 0.85];
  if (t > 0.45) { const u = (t - 0.45) / 0.3; return [1, 0.75 + 0.25 * u, 0.3 + 0.55 * u]; }
  if (t > 0.2) { const u = (t - 0.2) / 0.25; return [1, 0.4 + 0.35 * u, 0.08 + 0.22 * u]; }
  const u = t / 0.2; return [0.6 + 0.4 * u, 0.1 + 0.3 * u, 0.03 + 0.05 * u];
}
export class Particles {
  constructor(max = 12000) {
    this.max = max; this.n = 0;
    const f = () => new Float32Array(max);
    this.x = f(); this.y = f(); this.vx = f(); this.vy = f();
    this.life = f(); this.maxLife = f(); this.size = f(); this.grow = f();
    this.r = f(); this.g = f(); this.b = f(); this.a = f();
    this.grav = f(); this.drag = f();
    this.kind = new Uint8Array(max);
    this.hot = new Uint8Array(max); // 1: steel spark (streak + cooling colour)
    this.out = [new Float32Array(max * 7), new Float32Array(max * 7), new Float32Array(max * 7 * (1 + TRAIL))];
    this.counts = [0, 0, 0];
    this.live = [0, 0, 0];
    // per-kind budgets: dust can't starve debris and sparks of slots
    this.cap = [Math.floor(max * 0.6), Math.min(2500, max * 0.25 | 0), Math.min(3000, max * 0.25 | 0)];
  }

  spawn(kind, x, y, vx, vy, life, size, r, g, b, a = 1, grav = 0, drag = 0, grow = 0) {
    if (this.n >= this.max || this.live[kind] >= this.cap[kind]) return -1;
    this.live[kind]++;
    const i = this.n++;
    this.kind[i] = kind; this.hot[i] = 0;
    this.x[i] = x; this.y[i] = y; this.vx[i] = vx; this.vy[i] = vy;
    this.life[i] = life; this.maxLife[i] = life; this.size[i] = size; this.grow[i] = grow;
    this.r[i] = r; this.g[i] = g; this.b[i] = b; this.a[i] = a;
    this.grav[i] = grav; this.drag[i] = drag;
    return i;
  }

  // helis: rotor downwash pushes dust down and out from under each rotor
  // solid(x, y): what sparks bounce off (defaults to terrain)
  update(dt, world, helis = [], solid = (x, y) => world.solid(x, y)) {
    const wash = [];
    for (const h of helis) if (h.rotorSpeed > 10) wash.push(h.x, h.y, Math.min(1.5, h.rotorSpeed / 34) * (h.rho ?? 1));
    let i = 0;
    while (i < this.n) {
      this.life[i] -= dt;
      if (this.life[i] <= 0) { this._kill(i); continue; }
      const k = this.kind[i];
      this.vy[i] -= this.grav[i] * dt;
      const d = 1 - this.drag[i] * dt;
      this.vx[i] *= d; this.vy[i] *= d;
      if (k === PK.DUST) {
        for (let w = 0; w < wash.length; w += 3) {
          const dx = this.x[i] - wash[w], dy = this.y[i] - wash[w + 1];
          if (dy > 4 || dy < -50 || Math.abs(dx) > 40) continue;
          const f = wash[w + 2] * (1 - Math.abs(dx) / 40) * (1 + dy / 50) * 260 * dt;
          this.vx[i] += Math.sign(dx || 1) * f; this.vy[i] -= f * 0.35;
        }
        this.x[i] += this.vx[i] * dt; this.y[i] += this.vy[i] * dt;
      } else {
        const x = this.x[i], y = this.y[i], nx = x + this.vx[i] * dt, ny = y + this.vy[i] * dt;
        if (k === PK.SPARK) {
          if (!solid(nx, ny)) { this.x[i] = nx; this.y[i] = ny; }
          else if (this.hot[i]) { // bounce off the face it met, losing energy
            if (solid(nx, y)) this.vx[i] *= -0.45; else this.x[i] = nx;
            if (solid(this.x[i], ny)) { this.vy[i] *= -0.35; this.vx[i] *= 0.7; } else this.y[i] = ny;
          } else { this.vy[i] *= -0.4; this.vx[i] *= 0.6; }
        } else {
          // debris: resolve x then y, so it slides off walls and rests only on support
          if (world.solid(nx, y)) this.vx[i] *= -0.25; else this.x[i] = nx;
          if (world.solid(this.x[i], ny)) {
            if (this.vy[i] < 0) { this.vx[i] *= 0.5; if (this.life[i] > 0.8) this.life[i] = 0.8; }
            this.vy[i] = 0;
          } else this.y[i] = ny;
        }
      }
      this.size[i] += this.grow[i] * dt;
      i++;
    }
  }

  _kill(i) {
    this.live[this.kind[i]]--;
    const j = --this.n;
    if (i === j) return;
    this.kind[i] = this.kind[j]; this.hot[i] = this.hot[j];
    this.x[i] = this.x[j]; this.y[i] = this.y[j]; this.vx[i] = this.vx[j]; this.vy[i] = this.vy[j];
    this.life[i] = this.life[j]; this.maxLife[i] = this.maxLife[j]; this.size[i] = this.size[j]; this.grow[i] = this.grow[j];
    this.r[i] = this.r[j]; this.g[i] = this.g[j]; this.b[i] = this.b[j]; this.a[i] = this.a[j];
    this.grav[i] = this.grav[j]; this.drag[i] = this.drag[j];
  }

  build() {
    const c = this.counts; c[0] = c[1] = c[2] = 0;
    for (let i = 0; i < this.n; i++) {
      const k = this.kind[i], o = this.out[k], j = c[k]++ * 7;
      const t = this.life[i] / this.maxLife[i];
      let a = this.a[i];
      if (k === PK.SPARK && this.hot[i]) {
        a *= Math.min(1, t * 2.5);
        const [r, g, b] = heat(t), sz = this.size[i];
        o[j] = this.x[i]; o[j + 1] = this.y[i]; o[j + 2] = sz;
        o[j + 3] = r; o[j + 4] = g; o[j + 5] = b; o[j + 6] = a;
        // streak: fading, thinning points back along the velocity
        for (let q = 1; q <= TRAIL; q++) {
          const f = q / TRAIL, jj = c[k]++ * 7;
          o[jj] = this.x[i] - this.vx[i] * TRAIL_T * f; o[jj + 1] = this.y[i] - this.vy[i] * TRAIL_T * f;
          o[jj + 2] = sz * (1 - 0.25 * f); o[jj + 3] = r; o[jj + 4] = g * (1 - 0.3 * f); o[jj + 5] = b * (1 - 0.5 * f); o[jj + 6] = a * (1 - 0.8 * f);
        }
        continue;
      }
      if (k === PK.DUST) a *= Math.min(1, t * 1.6) * Math.min(1, (1 - t) * 8);
      else if (k === PK.SPARK) a *= t;
      else a *= Math.min(1, t * 2.5);
      o[j] = this.x[i]; o[j + 1] = this.y[i]; o[j + 2] = this.size[i];
      o[j + 3] = this.r[i]; o[j + 4] = this.g[i]; o[j + 5] = this.b[i]; o[j + 6] = a;
    }
  }

  draw(renderer) {
    this.build();
    if (this.counts[PK.DUST]) {
      renderer.beginDust();
      renderer.drawParticles(this.out[PK.DUST], this.counts[PK.DUST], 'soft');
      renderer.endDust(0.6);
    }
    renderer.drawParticles(this.out[PK.DEBRIS], this.counts[PK.DEBRIS], 'square');
    renderer.drawParticles(this.out[PK.SPARK], this.counts[PK.SPARK], 'add');
  }
}
