import { Renderer } from './gl.js';
import { Sound } from './audio.js';
import { Game } from './game.js';
import { Net } from './net.js';
import { CW, BASE_EVERY, airDensity } from './world.js';
import { PLAYER_COLORS } from './sprites.js';
import { setRes } from './res.js';
import { clamp } from './util.js';

const $ = (id) => document.getElementById(id);
const canvas = $('c');
let renderer;
try { renderer = new Renderer(canvas); } catch (e) {
  $('menu').hidden = true; $('fatal').hidden = false; $('fatalmsg').textContent = e.message;
  throw e;
}
const sound = new Sound();
let game = null, paused = false, lastOpts = null;

// ---------------------------------------------------------------- input
const keys = new Set();
const input = { sx: innerWidth / 2 + 200, sy: innerHeight / 2 + 60, mouse: false };
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  keys.add(e.code);
  if (e.code === 'Space') e.preventDefault();
  if (e.code === 'KeyM') sound.setMuted(!sound.muted);
  if (e.code === 'KeyP' && game && !game.net) { paused = !paused; $('paused').hidden = !paused; }
  if (e.code === 'Enter' && game && game.gameOver) start({ ...lastOpts, seed: Math.floor(Math.random() * 2 ** 31) });
});
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => { keys.clear(); input.mouse = false; });
canvas.addEventListener('mousemove', (e) => {
  if (e.clientX !== input.sx) input.moved = true; // horizontal sweeps can turn the heli
  input.sx = e.clientX; input.sy = e.clientY;
});
canvas.addEventListener('mousedown', (e) => { if (e.button === 0) input.mouse = true; });
addEventListener('mouseup', (e) => { if (e.button === 0) input.mouse = false; });
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

function readInput() {
  input.up = keys.has('KeyW') || keys.has('ArrowUp');
  input.down = keys.has('KeyS') || keys.has('ArrowDown');
  input.left = keys.has('KeyA') || keys.has('ArrowLeft');
  input.right = keys.has('KeyD') || keys.has('ArrowRight');
  input.fire = input.mouse || keys.has('Space');
  input.drop = keys.has('KeyC');
  return input;
}

// ---------------------------------------------------------------- menu
// Multiplayer is gated behind ?mp=1 until it's ready.
if (new URLSearchParams(location.search).has('mp')) $('mp').hidden = false;
$('server').value = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host || 'localhost:8080'}/ws`;
$('solo').onclick = () => {
  const q = new URLSearchParams(location.search);
  const seed = +q.get('seed') || Math.floor(Math.random() * 2 ** 31);
  start({ seed, name: $('name').value, res: +(q.get('res') || $('res').value), terrain: q.get('terrain') || $('terrain').value });
};
$('multi').onclick = async () => {
  $('neterr').textContent = '';
  const net = new Net($('server').value.trim());
  try {
    const hello = await net.connect($('name').value);
    const sector = $('spawn').value === 'sector';
    const spawnBase = sector ? (Math.random() < 0.5 ? -1 : 1) * (1 + Math.floor(Math.random() * 3)) : 0;
    net.onClose = () => { if (game && game.net === net) game.msg('DISCONNECTED', '#ff6b6b'); };
    start({ seed: hello.seed, net, color: hello.color, spawnBase, name: $('name').value, res: hello.res || 1, terrain: hello.terrain || 'classic' });
    net.flushQueue();
  } catch (e) { $('neterr').textContent = e.message; }
};

function start(opts) {
  lastOpts = opts;
  setRes(opts.res || 1);
  sound.init();
  game = new Game(renderer, sound, opts);
  window.__game = game;
  $('menu').hidden = true; $('over').hidden = true; $('hud').hidden = false;
  paused = false;
  canvas.focus();
}

// ---------------------------------------------------------------- HUD
const mm = $('minimap'), mctx = mm.getContext('2d');
let hudT = 0, helpT = 0;
function hud(dt) {
  if (!game) return;
  $('hurt').style.opacity = game.hurtT > 0 ? 1 : 0;
  // controls hint fades after a while so the speed readout has the bottom edge
  helpT += dt;
  $('help').style.opacity = paused || helpT < 20 ? '' : 0;
  hudT -= dt;
  if (hudT > 0) return;
  hudT = 0.1;
  const me = game.me, w = game.world;
  $('hp').style.width = `${Math.max(0, me.hp)}%`;
  $('hp').style.background = me.hp < 30 ? '#ff6b6b' : me.hp < 60 ? '#ffd166' : '#7ccf61';
  $('pass').textContent = `${me.passengers}/${me.cap}`;
  $('rescued').textContent = game.stats.rescued;
  $('lost').textContent = game.stats.lost;
  $('lives').textContent = game.lives === Infinity ? '∞' : Math.max(0, game.lives);
  $('alt').textContent = `${Math.round(me.alt || 0)}m · air ${Math.round(airDensity(me.y) * 100)}%`;
  $('held').textContent = `${game.controlledBases().length} held`;
  const be = game.baseAt(me.x);
  if (be) {
    const guns = be.guns();
    $('eng').textContent = `${be.roster} eng · ${be.civs} civ`;
    $('guns').textContent = guns.map((g) => g.online ? `${Math.round(g.hp / g.maxHp * 100)}%` : g.hp > 0 ? `build ${Math.round(g.hp / g.maxHp * 100)}%` : 'none').join(' · ');
  }
  const b = w.nearestBase(me.x);
  const d = Math.round((b.x - me.x) / 10);
  $('basenav').textContent = me.onPad ? (me.passengers ? 'UNLOADING' : 'ON PAD · REPAIRING') : `BASE ${d < 0 ? '◀' : '▶'} ${Math.abs(d)}m`;
  if (game.net) {
    const rows = [`<b>${me.name}</b> ${game.stats.rescued}`];
    for (const h of game.remote.values()) rows.push(`${h.name} ${h.rescued || 0}${h.dead ? ' ✝' : ''}`);
    $('players').innerHTML = rows.map((r) => `<div>${r.replace(/</g, '&lt;').replace(/&lt;(\/?)b>/g, '<$1b>')}</div>`).join('');
  }
  $('toasts').innerHTML = game.toasts.slice(-3).map((t) => `<div style="color:${t.color};opacity:${Math.min(1, t.t * 2)}">${t.text}</div>`).join('');
  if (game.gameOver && game.me.respawnT < 0 && $('over').hidden) {
    $('over').hidden = false;
    $('overstats').textContent = `Rescued ${game.stats.rescued} · Lost ${game.stats.lost} · Furthest base ${Math.abs(b.index)}`;
  }
  drawMinimap();
}

// Altitude widens the minimap: span and radar range grow with height above ground.
function drawMinimap() {
  const W = mm.width, H = mm.height, w = game.world, me = game.me;
  const vis = me.vis || 1;
  const span = CW * BASE_EVERY * 2.2 * (0.8 + vis * 0.5), x0 = me.x - span / 2, sx = W / span;
  const sy = H / Math.max(200, me.y + 40);
  mctx.clearRect(0, 0, W, H);
  mctx.fillStyle = 'rgba(140,110,70,0.8)';
  mctx.beginPath(); mctx.moveTo(0, H);
  for (let i = 0; i <= W; i += 4) mctx.lineTo(i, H - w.heightAt(x0 + i / sx) * sy);
  mctx.lineTo(W, H); mctx.fill();
  // radar: enemies show within a range that grows with altitude
  const radar = 260 * vis;
  mctx.strokeStyle = 'rgba(255,255,255,0.18)';
  mctx.strokeRect((me.x - radar - x0) * sx, 0, radar * 2 * sx, H);
  // civilians out in the open (they spot enemies near them), then enemies
  // seen by the radar or reported by a civilian
  mctx.fillStyle = 'rgba(123,223,242,0.9)';
  for (const c of game.openCivs()) mctx.fillRect((c.x - x0) * sx - 1, H - c.y * sy - 2, 2, 2);
  for (const { e, byHeli } of game.mapEnemies(radar)) {
    mctx.fillStyle = byHeli ? '#ff6b6b' : 'rgba(255,107,107,0.75)';
    mctx.fillRect((e.x - x0) * sx - 1.5, H - e.y * sy - 1.5, 3, 3);
  }
  for (let ci = Math.floor(x0 / CW); ci <= Math.floor((x0 + span) / CW); ci++) {
    for (const f of w.features(ci)) {
      const fx = ((f.x0 ?? f.x) - x0) * sx;
      if (f.type === 'base') { // held bases: bright pad and a flag; others a dim pad
        const be = game.ents.get(`${ci}:0`), held = be && be.controlled, bw = (f.x1 - f.x0) * sx, by = H - f.h * sy;
        mctx.fillStyle = held ? '#7ccf61' : 'rgba(124,207,97,0.3)';
        mctx.fillRect(fx, by - 6, bw, 4);
        if (held) { mctx.fillRect(fx + bw / 2, by - 16, 1, 10); mctx.fillStyle = '#9be564'; mctx.fillRect(fx + bw / 2 + 1, by - 16, 5, 3); }
      }
      else if (f.type === 'prison') {
        const p = game.ents.get(`${ci}:${w.features(ci).indexOf(f)}`);
        mctx.fillStyle = p && p.breached && p.released >= p.total ? '#666' : '#ffd166';
        mctx.fillRect(fx, H - f.h * sy - 5, 4, 5);
      } else if (f.type === 'hatch') { mctx.fillStyle = '#cde'; mctx.fillRect(fx, H - f.h * sy - 2, 2, 2); }
      else if (f.type === 'gun') {
        const gn = game.ents.get(`${ci}:${w.features(ci).indexOf(f)}`);
        mctx.fillStyle = gn && gn.online ? '#9be564' : '#556';
        mctx.fillRect(fx + 3, H - f.h * sy - 5, 3, 3);
      }
    }
  }
  const dot = (h, col) => { mctx.fillStyle = col; mctx.fillRect((h.x - x0) * sx - 2, H - h.y * sy - 2, 5, 5); };
  for (const h of game.remote.values()) if (!h.dead) {
    const c = PLAYER_COLORS[h.color % PLAYER_COLORS.length];
    dot(h, `rgb(${c.map((v) => Math.min(255, v * 400)).join(',')})`);
  }
  if (!me.dead) dot(me, '#fff');
}

// Floating label over each visible hangar: civilians sheltering inside and
// engineers (out working / total). Positioned every frame.
const labels = new Map();
function hangarLabels() {
  const seen = new Set();
  if (game) {
    const r = game.r, W = innerWidth, H = innerHeight;
    for (const e of game.activeEnts()) {
      if (e.type !== 'base') continue;
      const sx = ((e.x - r.cam[0]) / r.half[0] + 1) / 2 * W, sy = (1 - ((e.y + e.mask.h / 2 + 3 - r.cam[1]) / r.half[1] + 1) / 2) * H;
      if (sx < -100 || sx > W + 100 || sy < -40 || sy > H + 40) continue;
      seen.add(e.id);
      let el = labels.get(e.id);
      if (!el) { el = document.createElement('div'); el.className = 'hangar'; $('hud').appendChild(el); labels.set(e.id, el); }
      const out = e.roster - e.idle;
      const txt = `<span class="civ">${e.civs}</span> civ · <span class="eng">${e.roster}</span> eng${out ? ` (${out} out)` : ''}`;
      if (el.dataset.t !== txt) { el.innerHTML = txt; el.dataset.t = txt; }
      el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, -100%)`;
    }
  }
  for (const [id, el] of labels) if (!seen.has(id)) { el.remove(); labels.delete(id); }
}

// Flight instruments, drawn every frame on the edges.
// Left edge: an altitude ladder pinned to world heights (ticks every 10,
// labels every 50) dimming as the air thins, the lift ceiling in amber, a
// vertical-speed bar (ticks at the bump and damage landing speeds) and a boxed
// ALT / VS readout that rides at the heli's height. Bottom edge: ticks pinned
// to world x that stream past with speed, a bar from screen centre for
// horizontal speed with a boxed readout at its tip, and amber marks at the top
// speed reachable at this height. A faint flight-path marker shows where the
// heli will be in FPM_T seconds; everything turns amber/red when the descent
// can't be arrested before the ground.
const marks = $('marks'), kctx = marks.getContext('2d');
const LIFT_CEIL = 120 + 520 * Math.log(1.9); // where full collective only just hovers
const LAND_BUMP = 15, LAND_HURT = 36;        // landing speeds: Heli.move bounces / damages
const VS_K = 2, VS_MAX = 140;                // vertical speed bar: px per unit/s, clamp
const FPM_T = 0.6;
const C_OK = '255,255,255', C_UP = '124,207,97', C_WARN = '255,209,102', C_BAD = '255,107,107';
function readout(x, y, w, h, lines, rgb, align = 'left') {
  kctx.fillStyle = 'rgba(10,12,14,0.62)';
  kctx.strokeStyle = `rgba(${rgb},0.55)`;
  kctx.lineWidth = 1;
  kctx.beginPath(); kctx.roundRect(Math.round(x) + 0.5, Math.round(y) + 0.5, w, h, 3); kctx.fill(); kctx.stroke();
  kctx.textAlign = align; kctx.textBaseline = 'middle';
  const lh = h / lines.length;
  lines.forEach(([txt, font, col], i) => {
    kctx.font = font; kctx.fillStyle = col;
    kctx.fillText(txt, align === 'center' ? x + w / 2 : align === 'right' ? x + w - 6 : x + 6, y + lh * (i + 0.5) + 0.5);
  });
  kctx.textAlign = 'left';
}
function edgeMarks() {
  const dpr = devicePixelRatio || 1, W = innerWidth, H = innerHeight;
  if (marks.width !== Math.round(W * dpr) || marks.height !== Math.round(H * dpr)) {
    marks.width = Math.round(W * dpr); marks.height = Math.round(H * dpr);
  }
  kctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  kctx.clearRect(0, 0, W, H);
  const me = game && game.me;
  if (!me || me.dead) return;
  const r = game.r;
  const scrY = (wy) => (1 - ((wy - r.cam[1]) / r.half[1] + 1) / 2) * H;
  const scrX = (wx) => ((wx - r.cam[0]) / r.half[0] + 1) / 2 * W;
  const ppu = H / (2 * r.half[1]); // screen px per world unit
  const panel = document.querySelector('.panel.tl').getBoundingClientRect().bottom + 6;
  const small = '10px ui-monospace, Menlo, monospace';
  kctx.font = small;
  kctx.textBaseline = 'middle';

  // descent state: amber when landing would bump, red when it would hurt,
  // but only if the ground is closer than it takes to stop
  const alt = me.alt || 0, sink = -me.vy;
  const tooClose = !me.grounded && alt < me.stopDistance() * 1.15 + 3;
  const vsRgb = sink > LAND_HURT && tooClose ? C_BAD : sink > LAND_BUMP && tooClose ? C_WARN : me.vy > 2 ? C_UP : C_OK;
  const thin = me.y > LIFT_CEIL;

  // altitude ladder: zero is the ground under the heli, so labels match ALT
  const g0 = me.y - alt;
  const top = r.cam[1] + r.half[1] - g0, bot = r.cam[1] - r.half[1] - g0;
  const hy = scrY(me.y);
  const boxH = 32, boxY = clamp(hy - boxH / 2, panel, H - boxH - 6), boxX = 16, boxW = 62;
  for (let a = Math.max(0, Math.ceil(bot / 10) * 10); a <= top; a += 10) {
    const sy = scrY(g0 + a), major = a % 50 === 0;
    const op = (major ? 0.38 : 0.2) * (0.35 + 0.65 * airDensity(g0 + a));
    kctx.fillStyle = `rgba(255,255,255,${op})`;
    kctx.fillRect(0, sy - 0.5, major ? 10 : 5, 1);
    if (major && sy > panel && sy < H - 20 && (sy < boxY - 6 || sy > boxY + boxH + 6)) kctx.fillText(String(a), 13, sy);
  }
  const cy = scrY(LIFT_CEIL);
  if (cy > 0 && cy < H) {
    kctx.fillStyle = 'rgba(255,209,102,0.45)';
    kctx.fillRect(0, cy - 0.5, 16, 1);
    if (cy > panel && (cy < boxY - 6 || cy > boxY + boxH + 6)) kctx.fillText('THIN', 19, cy);
  }
  // ground under the heli: a solid line on the ladder when it's on screen
  const gy = scrY(g0);
  if (gy < H) { kctx.fillStyle = 'rgba(255,255,255,0.4)'; kctx.fillRect(0, gy - 1, 14, 2); }

  // vertical speed bar beside the readout, from the heli's height
  const vx0 = boxX + boxW + 6, vmid = boxY + boxH / 2;
  kctx.fillStyle = 'rgba(255,255,255,0.12)';
  kctx.fillRect(vx0, vmid - VS_MAX, 1, VS_MAX * 2);
  for (const [s, c] of [[LAND_BUMP, C_WARN], [LAND_HURT, C_BAD]]) {
    kctx.fillStyle = `rgba(${c},0.45)`;
    kctx.fillRect(vx0 - 2, vmid + s * VS_K - 0.5, 5, 1);
  }
  kctx.fillStyle = 'rgba(255,255,255,0.3)';
  kctx.fillRect(vx0 - 3, vmid - 0.5, 7, 1);
  const vb = clamp(-me.vy * VS_K, -VS_MAX, VS_MAX);
  kctx.fillStyle = `rgba(${vsRgb},0.8)`;
  kctx.fillRect(vx0 - 1, Math.min(vmid, vmid + vb), 3, Math.abs(vb));
  // caret from the box to the heli's true height (when the box is clamped)
  kctx.fillStyle = `rgba(${thin ? C_WARN : C_OK},0.7)`;
  kctx.beginPath(); kctx.moveTo(boxX - 1, clamp(hy, boxY + 4, boxY + boxH - 4)); kctx.lineTo(boxX - 6, clamp(hy, boxY + 4, boxY + boxH - 4) - 4);
  kctx.lineTo(boxX - 6, clamp(hy, boxY + 4, boxY + boxH - 4) + 4); kctx.fill();
  const vsTxt = Math.abs(me.vy) < 0.5 ? 'VS  0' : `VS ${me.vy > 0 ? '▲' : '▼'}${Math.round(Math.abs(me.vy))}`;
  readout(boxX, boxY, boxW, boxH, [
    [`${Math.round(alt)}m`, 'bold 14px ui-monospace, Menlo, monospace', thin ? `rgb(${C_WARN})` : '#fff'],
    [vsTxt, small, `rgb(${vsRgb})`],
  ], vsRgb === C_OK || vsRgb === C_UP ? (thin ? C_WARN : C_OK) : vsRgb);
  if (vsRgb === C_BAD || vsRgb === C_WARN) {
    kctx.font = 'bold 11px ui-monospace, Menlo, monospace';
    kctx.fillStyle = `rgba(${vsRgb},${vsRgb === C_BAD ? 0.6 + 0.4 * Math.sin(performance.now() / 70) : 0.9})`;
    kctx.fillText('SINK RATE', vx0 + 8, vmid);
  }

  // flight-path marker: where the heli will be in FPM_T s at this velocity
  const sp = Math.hypot(me.vx, me.vy);
  if (sp > 4) {
    const hx = scrX(me.x), lead = Math.min(sp * FPM_T, 90);
    const ux = me.vx / sp, uy = -me.vy / sp;
    const px = hx + ux * lead * ppu, py = hy + uy * lead * ppu, r0 = 26 * ppu;
    kctx.strokeStyle = `rgba(${vsRgb === C_OK || vsRgb === C_UP ? C_OK : vsRgb},0.35)`;
    kctx.lineWidth = 1.25;
    if (lead * ppu > r0 + 8) {
      kctx.beginPath(); kctx.moveTo(hx + ux * r0, hy + uy * r0); kctx.lineTo(px - ux * 5, py - uy * 5); kctx.stroke();
    }
    kctx.beginPath(); kctx.arc(px, py, 4, 0, Math.PI * 2); kctx.stroke();
  }

  // speed tape
  kctx.font = small;
  const left = r.cam[0] - r.half[0], right = r.cam[0] + r.half[0];
  for (let x = Math.ceil(left / 20) * 20; x <= right; x += 20) {
    const major = x % 100 === 0;
    kctx.fillStyle = `rgba(255,255,255,${major ? 0.3 : 0.16})`;
    kctx.fillRect(scrX(x) - 0.5, H - (major ? 8 : 4), 1, major ? 8 : 4);
  }
  const k = W * 0.4 / 100, mid = W / 2, top1 = me.topSpeed();
  const vmax = top1 * k;
  kctx.fillStyle = 'rgba(255,209,102,0.55)';
  kctx.fillRect(mid - vmax - 1, H - 9, 2, 9); kctx.fillRect(mid + vmax - 1, H - 9, 2, 9);
  const v = clamp(me.vx * k, -mid + 40, mid - 40);
  const hRgb = Math.abs(me.vx) > top1 * 0.92 ? C_WARN : C_OK;
  kctx.fillStyle = `rgba(${hRgb},0.7)`;
  kctx.fillRect(Math.min(mid, mid + v), H - 4, Math.abs(v), 4);
  kctx.fillStyle = 'rgba(255,255,255,0.5)';
  kctx.fillRect(mid - 0.5, H - 8, 1, 8);
  const hTxt = Math.abs(me.vx) < 0.5 ? '0' : `${me.vx < 0 ? '◀ ' : ''}${Math.round(Math.abs(me.vx))}${me.vx > 0 ? ' ▶' : ''}`;
  const sw = 64, sx0 = clamp(mid + v - sw / 2, 4, W - sw - 4);
  readout(sx0, H - 30, sw, 20, [[hTxt, 'bold 12px ui-monospace, Menlo, monospace', `rgb(${hRgb})`]], hRgb, 'center');
}

// ---------------------------------------------------------------- loop
let last = performance.now(), acc = 0;
const STEP = 1 / 60;
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (game && !paused) {
    acc += dt;
    let n = 0;
    while (acc >= STEP && n++ < 5) { game.update(STEP, readInput()); acc -= STEP; }
    if (n >= 5) acc = 0;
    game.render();
    hangarLabels();
    edgeMarks();
  } else if (!game) {
    renderer.resize();
    renderer.setCamera(now / 50, 110);
    renderer.drawSky(now / 1000);
  }
  hud(dt);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
addEventListener('resize', () => renderer.resize());

// Test hook: ?autostart=1 begins a solo game immediately
if (new URLSearchParams(location.search).get('autostart')) $('solo').click();
