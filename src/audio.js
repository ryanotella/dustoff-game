// Procedural WebAudio sound: no samples. Dirt hits thud, steel hits scrape,
// plus rotor, guns and explosions. Positional in 3D: the listener sits in
// front of the screen at the camera, sources sit on the play plane, and an
// HRTF panner gives left/right and above/below cues. Distance sets gain, air
// absorption, reverb send and a speed-of-sound delay. Shared outdoor reverb.
//
// HRTF panners are costly, so sounds don't get one each: they mix into the
// nearest of a fixed grid of direction buses (panner + that spot's air
// absorption), created on first use. The audio thread's load is then bounded
// by the directions in use, not by how many sounds play at once. Every sound
// ("voice") disconnects its nodes when its last source ends, so nothing piles
// up in the graph waiting for garbage collection.

const SOUND_SPEED = 686; // world units/s (343 m/s at ~0.5 m per unit)
const DEPTH = 0.6;       // listener distance from the play plane, x range: screen edge ~59° off-axis
// Direction bus grid, in multiples of the listener range (half screen width)
const BUS_X = [-4, -2.6, -1.7, -1.1, -0.65, -0.3, 0, 0.3, 0.65, 1.1, 1.7, 2.6, 4];
const BUS_Y = [-1, -0.45, 0, 0.45, 1, 1.8];
const nearest = (a, v) => { let b = 0; for (let i = 1; i < a.length; i++) if (Math.abs(a[i] - v) < Math.abs(a[b] - v)) b = i; return b; };

export class Sound {
  constructor() {
    this.ctx = null;
    this.lx = 0; this.ly = 0; this.range = 300;
    this.budget = {};
    this.muted = false;
    this.buses = new Map();
  }

  // ctx: optional context to render into (tests pass an OfflineAudioContext)
  init(ctx) {
    if (this.ctx) { this.ctx.resume?.(); return; }
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      ctx = new AC();
    }
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = 0.55;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14; comp.ratio.value = 6;
    this.master.connect(comp).connect(ctx.destination);
    const len = ctx.sampleRate * 2;
    this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    // soft clipper used to give transients grit
    this.curve = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) { const x = i / 511.5 - 1; this.curve[i] = Math.tanh(x * 3) / Math.tanh(3); }
    // outdoor reverb: sparse early reflections then a diffuse decaying tail
    const irLen = Math.floor(ctx.sampleRate * 1.4), ir = ctx.createBuffer(2, irLen, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const b = ir.getChannelData(ch);
      for (let i = 0; i < irLen; i++) b[i] = (Math.random() * 2 - 1) * (1 - i / irLen) ** 3 * (i < ctx.sampleRate * 0.03 ? 0.2 : 0.5);
      for (const ms of [23, 41, 67, 97]) b[Math.floor(ctx.sampleRate * (ms + ch * 7) / 1000)] += 0.6;
    }
    this.verb = ctx.createConvolver(); this.verb.buffer = ir;
    const wet = ctx.createGain(); wet.gain.value = 0.5;
    this.verb.connect(wet).connect(this.master);
    this._rotor();
  }

  setMuted(m) { this.muted = m; if (this.master) this.master.gain.value = m ? 0 : 0.55; }

  _rotor() {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noise; src.loop = true;
    const bp = ctx.createBiquadFilter();
    bp.type = 'lowpass'; bp.frequency.value = 260; bp.Q.value = 2;
    const amp = ctx.createGain(); amp.gain.value = 0;
    const chop = ctx.createGain(); chop.gain.value = 0.5;
    const lfo = ctx.createOscillator(); lfo.type = 'sawtooth'; lfo.frequency.value = 15;
    const lfoAmt = ctx.createGain(); lfoAmt.gain.value = 0.5;
    lfo.connect(lfoAmt).connect(chop.gain);
    const pan = this._panner(0, 0);
    src.connect(bp).connect(chop).connect(amp).connect(pan).connect(this.master);
    src.start(); lfo.start();
    this.rotorAmp = amp; this.rotorLfo = lfo; this.rotorBp = bp; this.rotorPan = pan;
  }

  // Own rotor: level, chop rate, and where the heli is (defaults to the camera)
  setRotor(level, rate, x = this.lx, y = this.ly) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.rotorAmp.gain.setTargetAtTime(level * 0.9, t, 0.1);
    this.rotorLfo.frequency.setTargetAtTime(rate, t, 0.1);
    this.rotorBp.frequency.setTargetAtTime(200 + rate * 8, t, 0.1);
    this._place(this.rotorPan, x - this.lx, y - this.ly, 0.05);
  }

  // HRTF panner; distance is handled in _out, so its own rolloff is off
  _panner(dx, dy) {
    const p = this.ctx.createPanner();
    p.panningModel = 'HRTF'; p.distanceModel = 'linear'; p.rolloffFactor = 0;
    this._place(p, dx, dy);
    return p;
  }
  // Source at (dx, dy) on the play plane, relative to the listener, which faces
  // the screen (-z) from DEPTH x range in front of it. smooth: glide time (s).
  _place(p, dx, dy, smooth = 0) {
    const z = -this.range * DEPTH;
    if (!p.positionX) { p.setPosition(dx, dy, z); return; }
    const t = this.ctx.currentTime;
    for (const [a, v] of [[p.positionX, dx], [p.positionY, dy], [p.positionZ, z]]) {
      if (smooth) a.setTargetAtTime(v, t, smooth); else a.value = v;
    }
  }

  listen(x, y, range) { this.lx = x; this.ly = y; this.range = range; }

  // Rate limit per sound type (per 100ms window)
  _ok(kind, max) {
    const now = performance.now();
    let b = this.budget[kind];
    if (!b || now - b.t > 100) b = this.budget[kind] = { t: now, n: 0 };
    return ++b.n <= max;
  }

  // Direction bus nearest to (dx, dy) relative to the listener: air
  // absorption for that distance, an HRTF panner at that spot, and a reverb
  // send input filtered the same way. Positions are in range units, so a bus
  // stays valid when the window (and with it the range) changes.
  _bus(dx, dy) {
    const ix = nearest(BUS_X, dx / this.range), iy = nearest(BUS_Y, dy / this.range), key = ix * 16 + iy;
    let b = this.buses.get(key);
    if (b) return b;
    const ctx = this.ctx, bx = BUS_X[ix], by = BUS_Y[iy], k = Math.hypot(bx, by);
    const lp = () => { const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 18000 / (1 + k * 4); f.Q.value = 0.5; return f; };
    const pan = ctx.createPanner();
    pan.panningModel = 'HRTF'; pan.distanceModel = 'linear'; pan.rolloffFactor = 0;
    const z = -DEPTH;
    if (pan.positionX) { pan.positionX.value = bx; pan.positionY.value = by; pan.positionZ.value = z; } else pan.setPosition(bx, by, z);
    b = { dry: lp(), wet: lp() };
    b.dry.connect(pan).connect(this.master);
    b.wet.connect(this.verb);
    this.buses.set(key, b);
    return b;
  }

  // A voice: a sound's input node. Sources feeding it (via _noise/_tone, also
  // through _drive) are counted; when the last one ends, the voice's own nodes
  // are disconnected.
  _voice(node, extra = []) {
    node.voice = { n: 0, nodes: [node, ...extra] };
    return node;
  }
  _track(dest, nodes, src) {
    const v = dest.voice;
    if (v) v.n++;
    src.onended = () => {
      for (const n of nodes) n.disconnect();
      if (v && --v.n === 0) for (const n of v.nodes) n.disconnect();
    };
  }

  // Positional output: exact distance gain into the nearest direction bus, and
  // an optional reverb send that grows with distance. Returns [input node,
  // start time]: the start waits for the sound to travel.
  _out(x, y, vol, wet = 0) {
    const ctx = this.ctx;
    const dx = x - this.lx, dy = y - this.ly;
    const d = Math.hypot(dx, dy), k = d / this.range;
    const g = vol / (1 + k * k * 3);
    if (g < 0.01) return [];
    const bus = this._bus(dx, dy);
    const gain = ctx.createGain(); gain.gain.value = g;
    gain.connect(bus.dry);
    const extra = [];
    if (wet) { const s = ctx.createGain(); s.gain.value = wet * (1 + k); gain.connect(s).connect(bus.wet); extra.push(s); }
    return [this._voice(gain, extra), ctx.currentTime + d / SOUND_SPEED];
  }

  _drive(dest, amount = 1) {
    const ws = this.ctx.createWaveShaper(); ws.curve = this.curve;
    const pre = this.ctx.createGain(); pre.gain.value = amount;
    pre.connect(ws).connect(dest);
    // sources into the drive count toward the voice it feeds
    pre.voice = dest.voice; if (dest.voice) dest.voice.nodes.push(pre, ws);
    return pre;
  }

  _noise(dest, t, dur, type, f0, f1, q, peak, attack = 0.002) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.playbackRate.value = 0.8 + Math.random() * 0.4;
    const f = ctx.createBiquadFilter();
    f.type = type; f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g).connect(dest);
    this._track(dest, [src, f, g], src);
    src.start(t, Math.random() * 1.5, dur + 0.05);
  }

  _tone(dest, t, dur, type, f0, f1, peak) {
    const ctx = this.ctx;
    const o = ctx.createOscillator(); o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(10, f1), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(dest);
    this._track(dest, [o, g], o);
    o.start(t); o.stop(t + dur + 0.05);
  }

  // Heli chin gun (~11 rounds/s). A real report is a sub-millisecond crack, a
  // broadband muzzle blast with a low thump, the action cycling, and the
  // terrain answering back; no pitched "pew" tone.
  gun(x, y) {
    if (!this.ctx || !this._ok('gun', 3)) return;
    const [o, t] = this._out(x, y, 0.55, 0.35); if (!o) return;
    const p = 0.9 + Math.random() * 0.2;
    this._noise(o, t, 0.012, 'highpass', 3500 * p, 2500, 0.7, 0.9, 0.0005);           // crack
    this._noise(this._drive(o, 2), t, 0.1, 'lowpass', 2200 * p, 160, 0.8, 0.8, 0.001); // blast
    this._tone(o, t, 0.08, 'sine', 150 * p, 42, 0.7);                                   // thump
    this._noise(o, t + 0.02 + Math.random() * 0.01, 0.012, 'bandpass', 4500 * p, 4000, 5, 0.12, 0.0005); // action
  }

  // Drone gun: smaller calibre, drier and higher, so it reads as the enemy
  droneGun(x, y) {
    if (!this.ctx || !this._ok('dgun', 3)) return;
    const [o, t] = this._out(x, y, 0.45, 0.2); if (!o) return;
    this._noise(o, t, 0.01, 'highpass', 5000, 4000, 0.7, 0.7, 0.0005);
    this._noise(this._drive(o, 1.5), t, 0.05, 'bandpass', 2600, 900, 1.2, 0.7, 0.001);
  }

  // Concrete/rock deflection: a hard chip and a short whine
  ricochet(x, y) {
    if (!this.ctx || !this._ok('rico', 3)) return;
    const [o, t] = this._out(x, y, 0.3, 0.2); if (!o) return;
    const f = 1800 + Math.random() * 1600;
    this._noise(o, t, 0.03, 'bandpass', 2500, 1200, 1, 0.6, 0.0005);
    if (Math.random() < 0.4) this._tone(o, t + 0.01, 0.18, 'sawtooth', f, f * 0.55, 0.05);
  }

  // Dirt / masonry impact: low body thump plus a soft crumble
  thud(x, y, size = 1) {
    if (!this.ctx || !this._ok('thud', 4)) return;
    const [o, t] = this._out(x, y, Math.min(1, 0.35 + size * 0.08)); if (!o) return;
    const f = 70 + Math.random() * 40;
    this._tone(o, t, 0.16 + size * 0.02, 'sine', f * 1.8, f * 0.6, 0.8);
    this._noise(o, t, 0.12 + Math.min(0.3, size * 0.03), 'lowpass', 700, 150, 0.7, 0.5);
  }

  // Steel impact: a dull, damped clank on thick plate, then a gritty scrape
  // made of irregular broadband grains (metal tearing/grinding), not a ring.
  scratch(x, y) {
    if (!this.ctx || !this._ok('scratch', 4)) return;
    const [o, t] = this._out(x, y, 0.45, 0.12); if (!o) return;
    const f = 240 + Math.random() * 160;
    this._tone(o, t, 0.045, 'triangle', f, f * 0.7, 0.3);
    this._noise(o, t, 0.03, 'bandpass', 1000 + Math.random() * 500, 600, 1.2, 0.55, 0.0005);
    const grit = this._drive(o, 2.5);
    const n = 5 + Math.floor(Math.random() * 6);
    let tt = t + 0.004;
    for (let i = 0; i < n; i++) {
      const dur = 0.005 + Math.random() * 0.016, fc = 1200 + Math.random() * 2800;
      this._noise(grit, tt, dur, 'bandpass', fc, fc * (0.6 + Math.random() * 0.3), 0.8, 0.12 + 0.3 * (1 - i / n) * Math.random(), 0.0008);
      tt += dur * (0.4 + Math.random());
    }
  }

  explosion(x, y, size = 1) {
    if (!this.ctx || !this._ok('boom', 2)) return;
    const [o, t] = this._out(x, y, Math.min(1.2, 0.6 + size * 0.2)); if (!o) return;
    this._noise(o, t, 0.9 + size * 0.3, 'lowpass', 1400, 80, 0.8, 1, 0.01);
    this._tone(o, t, 0.7, 'sine', 90, 30, 0.9);
  }

  // Base flak gun: deep cannon report with a long outdoor tail
  cannon(x, y) {
    if (!this.ctx || !this._ok('cannon', 2)) return;
    const [o, t] = this._out(x, y, 0.6, 0.5); if (!o) return;
    this._noise(o, t, 0.015, 'highpass', 2500, 2000, 0.7, 0.7, 0.0005);
    this._noise(this._drive(o, 2), t, 0.35, 'lowpass', 1500, 90, 0.8, 0.9, 0.002);
    this._tone(o, t, 0.3, 'sine', 95, 38, 0.8);
  }

  // Engineer at work: short metallic tap
  tool(x, y) {
    if (!this.ctx || !this._ok('tool', 2)) return;
    const [o, t] = this._out(x, y, 0.2); if (!o) return;
    this._noise(o, t, 0.02, 'bandpass', 3200 + Math.random() * 800, 2500, 3, 0.5, 0.0005);
    this._tone(o, t, 0.03, 'triangle', 420, 300, 0.2);
  }

  shellFire(x, y) {
    if (!this.ctx || !this._ok('shell', 2)) return;
    const [o, t] = this._out(x, y, 0.6); if (!o) return;
    this._noise(o, t, 0.3, 'lowpass', 1800, 200, 1, 0.9);
    this._tone(o, t, 0.25, 'triangle', 140, 50, 0.6);
  }

  blip(up = true) {
    if (!this.ctx || !this._ok('blip', 3)) return;
    const t = this.ctx.currentTime;
    const g = this._voice(this.ctx.createGain()); g.gain.value = 0.25; g.connect(this.master);
    this._tone(g, t, 0.12, 'square', up ? 660 : 990, up ? 990 : 660, 0.2);
  }

  alarm() {
    if (!this.ctx || !this._ok('alarm', 1)) return;
    const t = this.ctx.currentTime;
    const g = this._voice(this.ctx.createGain()); g.gain.value = 0.15; g.connect(this.master);
    this._tone(g, t, 0.18, 'square', 880, 870, 0.3);
  }
}
