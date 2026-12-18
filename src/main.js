import { Renderer } from './gl.js';
import { Sound } from './audio.js';
import { Game } from './game.js';
import { Net } from './net.js';
import { CW, BASE_EVERY, airDensity } from './world.js';
import { PLAYER_COLORS } from './sprites.js';
import { setRes } from './res.js';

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
$('server').value = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host || 'localhost:8080'}/ws`;
// Multiplayer is gated behind ?mp=1 until it's ready.
if (new URLSearchParams(location.search).has('mp')) $('mp').hidden = false;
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
let hudT = 0;
function hud(dt) {
  if (!game) return;
  $('hurt').style.opacity = game.hurtT > 0 ? 1 : 0;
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

// Edge markers, drawn faint every frame. Left edge: an altitude ladder pinned
// to world heights (ticks every 10, labels every 50), dimming as the air thins,
// with the lift ceiling in amber and a caret at the heli. Bottom edge: ticks
// pinned to world x that stream past with speed, a bar from screen centre for
// horizontal speed, and amber marks at the top speed reachable at this height.
const marks = $('marks'), kctx = marks.getContext('2d');
const LIFT_CEIL = 120 + 520 * Math.log(1.9); // where full collective only just hovers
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
  const panel = document.querySelector('.panel.tl').getBoundingClientRect().bottom + 6;
  kctx.font = '10px ui-monospace, Menlo, monospace';
  kctx.textBaseline = 'middle';

  // altitude ladder: zero is the ground under the heli, so labels match ALT
  const g0 = me.y - (me.alt || 0);
  const top = r.cam[1] + r.half[1] - g0, bot = r.cam[1] - r.half[1] - g0;
  const hy = scrY(me.y);
  for (let a = Math.max(0, Math.ceil(bot / 10) * 10); a <= top; a += 10) {
    const sy = scrY(g0 + a), major = a % 50 === 0;
    const op = (major ? 0.32 : 0.18) * (0.35 + 0.65 * airDensity(g0 + a));
    kctx.fillStyle = `rgba(255,255,255,${op})`;
    kctx.fillRect(0, sy - 0.5, major ? 10 : 5, 1);
    if (major && sy > panel && sy < H - 20 && Math.abs(sy - hy) > 10) kctx.fillText(String(a), 13, sy);
  }
  const cy = scrY(LIFT_CEIL);
  if (cy > 0 && cy < H) {
    kctx.fillStyle = 'rgba(255,209,102,0.35)';
    kctx.fillRect(0, cy - 0.5, 16, 1);
    if (cy > panel && Math.abs(cy - hy) > 10) kctx.fillText('THIN', 19, cy);
  }
  kctx.fillStyle = 'rgba(255,255,255,0.55)';
  kctx.beginPath(); kctx.moveTo(1, hy); kctx.lineTo(7, hy - 4); kctx.lineTo(7, hy + 4); kctx.fill();
  if (hy > panel) kctx.fillText(`${Math.round(me.alt || 0)}`, 10, hy);

  // speed tape
  const left = r.cam[0] - r.half[0], right = r.cam[0] + r.half[0];
  for (let x = Math.ceil(left / 20) * 20; x <= right; x += 20) {
    const major = x % 100 === 0;
    kctx.fillStyle = `rgba(255,255,255,${major ? 0.28 : 0.15})`;
    kctx.fillRect(scrX(x) - 0.5, H - (major ? 8 : 4), 1, major ? 8 : 4);
  }
  const k = W * 0.4 / 100, mid = W / 2;
  const vmax = me.topSpeed() * k;
  kctx.fillStyle = 'rgba(255,209,102,0.4)';
  kctx.fillRect(mid - vmax - 0.5, H - 7, 1, 7); kctx.fillRect(mid + vmax - 0.5, H - 7, 1, 7);
  const v = me.vx * k;
  kctx.fillStyle = 'rgba(255,255,255,0.45)';
  kctx.fillRect(Math.min(mid, mid + v), H - 2, Math.abs(v), 2);
  kctx.fillRect(mid - 0.5, H - 5, 1, 5);
  kctx.textBaseline = 'bottom';
  kctx.textAlign = v < 0 ? 'right' : 'left';
  if (Math.abs(me.vx) > 1) kctx.fillText(`${Math.round(Math.abs(me.vx))}`, mid + v + (v < 0 ? -4 : 4), H - 2);
  kctx.textAlign = 'left';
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
