// Feature checks: landing stability, mouse-sweep turning, altitude/air
// density, buildings blocking enemy shells, base engineers (artillery build,
// crater repair, flak) and multiplayer replay of engineer fills.
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const RES = process.env.RES === '1' ? '1' : '2';
const PORT = process.env.TEST_PORT || (RES === '2' ? 8140 : 8138);
const URL = `http://localhost:${PORT}/`;
const shots = process.env.SHOTS || '.scratch';
const srv = spawn(process.execPath, ['server/server.js'], { env: { ...process.env, PORT, SEED: '777', RES }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((resolve, reject) => {
  srv.stdout.once('data', resolve);
  srv.once('exit', (code) => reject(new Error(`server exited (${code}) before listening`)));
});

const errors = [];
const fail = (m) => { errors.push(m); console.log('  FAIL', m); };
const ok = (c, m, info = '') => { if (c) console.log('  ok  ', m, info); else fail(`${m} ${info}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let browser;

async function page(name) {
  const p = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error') errors.push(`${name} console: ${m.text()}`); });
  return p;
}
// world -> screen pixel for mouse moves
const toScreen = (p, x, y) => p.evaluate(([x, y]) => {
  const r = window.__game.r;
  return [((x - r.cam[0]) / r.half[0] + 1) / 2 * innerWidth, (1 - ((y - r.cam[1]) / r.half[1] + 1) / 2) * innerHeight];
}, [x, y]);
// wait until the game clock has advanced secs (slow CI renders a few fps; the clock is capped per frame)
const gameWait = async (p, secs, maxMs = 60000) => {
  const t0 = await p.evaluate(() => window.__game.time), end = Date.now() + maxMs;
  while (Date.now() < end && (await p.evaluate(() => window.__game.time)) - t0 < secs) await sleep(100);
};
// wait for n animation frames (each one runs a game update)
const frames = (p, n = 3) => p.evaluate((n) => new Promise((res) => { const t = () => (--n <= 0 ? res() : requestAnimationFrame(t)); requestAnimationFrame(t); }), n);
// hold a key until the game state shows it registered (a short wall-clock tap can fall between frames)
const holdUntil = async (p, key, expr) => {
  await p.keyboard.down(key);
  await p.waitForFunction(`(${expr})(window.__game)`, null, { timeout: 30000 }).catch(() => {});
  await p.keyboard.up(key); await frames(p);
};
// sample a value once per animation frame for n frames
const sample = (p, expr, n) => p.evaluate(([expr, n]) => new Promise((res) => {
  const f = new Function('g', `return ${expr}`), out = [];
  const tick = () => { out.push(f(window.__game)); if (out.length >= n) res(out); else requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}), [expr, n]);

try {
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] });
  const a = await page('solo');
  console.log(`cell resolution ${RES}`);
  await a.goto(URL + `?seed=1234&autostart=1&res=${RES}`);
  await sleep(1200);

  console.log('landing');
  // drop from 25 above the pad with the collective down, then measure rest stability
  // no enemy fire during the landing checks: a shell landing nearby moves the heli
  const calm = () => a.evaluate(() => { const g = window.__game; for (const e of [...g.activeEnts()]) if (e.type === 'tank' || e.type === 'drone') e.dead = true; g.projectiles.length = 0; });
  await a.evaluate(() => { const g = window.__game, b = g.world.baseCenter(0); g.me.x = (b.padX0 + b.padX1) / 2 - 3 * b.side; g.me.y = b.y + 30; g.me.vx = 0; g.me.vy = 0; g.me.rot = 0; g.cam[1] = g.me.y; });
  await frames(a); await calm(); await sleep(100);
  const p0 = await toScreen(a, (await a.evaluate(() => window.__game.me.x)) + 150, await a.evaluate(() => window.__game.me.y - 10));
  await a.mouse.move(p0[0], p0[1]);
  await a.keyboard.down('KeyS');
  const drop = await sample(a, 'g.me.y', 150);
  await a.keyboard.up('KeyS');
  const rest = await sample(a, '[g.me.y, g.me.rot, g.me.landed, g.me.vx, g.me.vy, g.me.grounded]', 90);
  let reversals = 0;
  const contact = drop.findIndex((y, i) => i > 0 && Math.abs(y - drop[i - 1]) < 1e-4);
  for (let i = Math.max(2, contact); i < drop.length; i++) if ((drop[i] - drop[i - 1]) * (drop[i - 1] - drop[i - 2]) < -1e-8) reversals++;
  const ys = rest.map((r) => r[0]);
  ok(Math.max(...ys) - Math.min(...ys) < 0.02, 'heli rests without vertical jitter', `range=${(Math.max(...ys) - Math.min(...ys)).toFixed(4)}`);
  ok(reversals === 0, 'touchdown settles without bouncing', `reversals=${reversals}`);
  ok(rest.every((r) => r[2]), 'stays landed while resting', rest.filter((r) => !r[2]).length ? JSON.stringify(rest.find((r) => !r[2])) : '');

  // uneven ground: find the bumpiest stretch in chunk 3 and land on it
  await a.evaluate(() => {
    const g = window.__game, w = g.world;
    let best = 3 * 128 + 30, bv = -1;
    for (let x = 3 * 128 + 25; x < 4 * 128 - 25; x += 3) { const v = Math.abs(w.heightAt(x - 15) - w.heightAt(x + 15)); if (v > bv && v < 10) { bv = v; best = x; } }
    g.me.x = best; g.me.y = w.heightAt(best) + 30; g.me.vx = 0; g.me.vy = 0; g.me.rot = 0; g.cam[0] = g.me.x; g.cam[1] = g.me.y;
  });
  await frames(a); await calm(); // after a frame has spawned chunk 3, whose enemies are active now
  const p1s = await toScreen(a, (await a.evaluate(() => window.__game.me.x)) + 150, await a.evaluate(() => window.__game.me.y - 10));
  await a.mouse.move(p1s[0], p1s[1]);
  await a.keyboard.down('KeyS'); await gameWait(a, 2.5); await a.keyboard.up('KeyS');
  const rough = await sample(a, '[g.me.y, g.me.rot]', 90);
  const ry = rough.map((r) => r[0]), rr = rough.map((r) => r[1]);
  ok(Math.max(...ry) - Math.min(...ry) < 0.02 && Math.max(...rr) - Math.min(...rr) < 0.01, 'rests still on uneven ground',
    `y range=${(Math.max(...ry) - Math.min(...ry)).toFixed(4)} rot range=${(Math.max(...rr) - Math.min(...rr)).toFixed(4)}`);

  console.log('mouse sweep turns the heli');
  await a.evaluate(() => { const g = window.__game; g.me.y += 40; g.me.vy = 0; g.me.facing = 1; });
  await sleep(200);
  const hx = await a.evaluate(() => [window.__game.me.x, window.__game.me.y]);
  let sp = await toScreen(a, hx[0] + 40, hx[1]); await a.mouse.move(sp[0], sp[1]); await frames(a);
  sp = await toScreen(a, hx[0] - 40, hx[1]); await a.mouse.move(sp[0], sp[1], { steps: 8 }); await frames(a);
  const f1 = await a.evaluate(() => window.__game.me.facing);
  sp = await toScreen(a, hx[0] + 40, hx[1]); await a.mouse.move(sp[0], sp[1], { steps: 8 }); await frames(a);
  const f2 = await a.evaluate(() => window.__game.me.facing);
  ok(f1 === -1 && f2 === 1, 'facing follows the mouse across the chopper', `${f1},${f2}`);

  // turned away from the cursor with the keys: the tail points at the cursor,
  // so vertical mouse control is inverted (cursor above -> nose down) and smooth
  await holdUntil(a, 'ArrowLeft', '(g) => g.me.facing === -1');
  const behind = [];
  for (const dy of [30, 0, -30]) {
    const h = await a.evaluate(() => [window.__game.me.x, window.__game.me.y]);
    sp = await toScreen(a, h[0] + 60, h[1] + dy); await a.mouse.move(sp[0], sp[1]); await frames(a);
    behind.push(await a.evaluate(() => [window.__game.me.facing, window.__game.me.targetRot * window.__game.me.facing]));
  }
  const pitch = behind.map((b) => +b[1].toFixed(2));
  ok(behind.every((b) => b[0] === -1) && pitch[0] < -0.3 && Math.abs(pitch[1]) < 0.15 && pitch[2] > 0.3,
    'cursor behind the gun inverts vertical control', JSON.stringify(pitch));
  await holdUntil(a, 'ArrowRight', '(g) => g.me.facing === 1');

  console.log('altitude');
  await a.evaluate(() => { const g = window.__game; g.me.y = 300; g.me.vy = 0; g.cam[1] = 300; });
  const pm = await toScreen(a, (await a.evaluate(() => window.__game.me.x)) + 60, await a.evaluate(() => window.__game.me.y));
  await a.mouse.move(pm[0], pm[1]);
  await a.keyboard.down('KeyW');
  const alt = await sample(a, '[g.me.y, g.cam[1], g.me.vis]', 600);
  await a.keyboard.up('KeyW');
  const top = Math.max(...alt.map((v) => v[0]));
  ok(top > 400 && top < 520, 'climbs past the old 256 ceiling but thin air limits it', `max y=${top.toFixed(1)}`);
  ok(alt[alt.length - 1][1] > 350, 'camera pans up with the heli', `cam y=${alt[alt.length - 1][1].toFixed(1)}`);
  ok(alt[alt.length - 1][2] > 2, 'high heli is more visible to enemies', `vis=${alt[alt.length - 1][2].toFixed(2)}`);
  await a.screenshot({ path: `${shots}/f1-altitude.png` });

  const dr = await a.evaluate(async () => {
    const g = window.__game, { Drone } = await import('/src/entities.js');
    const d = new Drone(g, 'altdrone', 0, g.me.x + 60);
    d.y = 300; g.me.y = 470; g.me.vis = 3;
    const ys = [];
    for (let i = 0; i < 600; i++) { d.update(1 / 60); ys.push(d.y); }
    return { max: Math.max(...ys), end: ys[ys.length - 1] };
  });
  ok(dr.max < 345, 'drones can not follow a heli into thin air', JSON.stringify(dr));

  console.log('tank shells hit prisons');
  const shell = await a.evaluate(() => {
    const g = window.__game;
    let pr = null;
    for (let ci = 2; ci < 40 && !pr; ci++) g.world.features(ci).forEach((f, i) => { if (!pr && f.type === 'prison') { g.spawnChunkEnts(ci); pr = g.ents.get(`${ci}:${i}`); } });
    g.me.x = pr.x - 60; g.me.y = pr.y + 60; g.cam[0] = g.me.x; g.cam[1] = g.me.y;
    g.update(1 / 60, { sx: 0, sy: 0 });
    const hp0 = pr.hp, x1 = pr.x + pr.mask.w / 2;
    g.projectiles = [];
    g.fireProjectile({ k: 's', x: pr.x - 40, y: pr.y + 2, vx: 150, vy: 6 }, true);
    let maxX = -Infinity;
    for (let i = 0; i < 120; i++) { g.updateProjectiles(1 / 60); for (const p of g.projectiles) if (p.k === 's') maxX = Math.max(maxX, p.x); }
    return { hp0, hp1: pr.hp, maxX, x1, left: g.projectiles.filter((p) => p.k === 's').length };
  });
  ok(shell.left === 0 && shell.maxX < shell.x1, 'tank shell stops at the prison wall', JSON.stringify(shell));
  ok(shell.hp1 < shell.hp0, 'shell damages the prison');

  console.log('no hanging sprite bits, shootable wrecks');
  const bits = await a.evaluate(async () => {
    const g = window.__game, w = g.world, { makePrisonMask } = await import('/src/sprites.js'), { Tank } = await import('/src/entities.js');
    // a prison-sized brick sprite (not the live prison: later tests use it)
    const m = makePrisonMask(5), cw = m.cw, r = m.r;
    // cut a ring round a block high on the wall: the block must fall with the next removal
    const bx = Math.floor(m.cw * 0.3), by = Math.floor(m.ch * 0.6), ring = [], block = [];
    for (let y = by - 2 * r; y < by + 4 * r; y++) for (let x = bx - 2 * r; x < bx + 4 * r; x++) {
      const inner = x >= bx && x < bx + 2 * r && y >= by && y < by + 2 * r;
      (inner ? block : ring).push(y * cw + x);
    }
    m.removeIndices(ring);
    const hadBlock = block.filter((i) => m.cells[i]).length;
    const fell = m.dropFloating();
    const blockLeft = block.filter((i) => m.cells[i]).length;
    // heavy random fire: nothing may be left unattached
    let seed = 3; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const m2 = makePrisonMask(6);
    for (let k = 0; k < 300; k++) { m2.removeNear(rnd() * m2.w, rnd() * m2.h, 1 + rnd() * 2.5, rnd); m2.dropFloating(); }
    const live = m2._held(m2.cells), anch = m2._held(m2.orig);
    let hanging = 0; for (let i = 0; i < m2.cells.length; i++) if (m2.cells[i] && anch[i] && !live[i]) hanging++;
    // a dead tank's wreck: bullets eventually punch through it
    const tx = 30 * 128 + 50, t = new Tank(g, 'wrecktest', 30, tx);
    g.addEnt(t); t.hp = 0; t.update(1 / 60);
    let hits = 0;
    // keep shooting along the hull's centre line (the old 30% removal cap made wrecks bulletproof)
    while (t.mask.removed / t.mask.total < 0.6 && hits < 600) { g.hitEntity(t, t.x + (rnd() - 0.5) * t.mask.w, t.y + (rnd() - 0.5) * 3, 0, 1.3); hits++; }
    const through = t.mask.removed / t.mask.total >= 0.6;
    g.removeEnt(t);
    return { hadBlock, fell: fell.length, blockLeft, hanging, removed2: +(m2.removed / m2.total).toFixed(2), dead: t.dead, hits, through, wreckRemoved: +(t.mask.removed / t.mask.total).toFixed(2) };
  });
  ok(bits.hadBlock > 0 && bits.blockLeft === 0, 'brick cut off from the building falls instead of hanging', JSON.stringify(bits));
  ok(bits.hanging === 0, 'heavy fire leaves no floating sprite cells', JSON.stringify(bits));
  ok(bits.dead && bits.through, 'tank wrecks can be shot through', JSON.stringify(bits));

  console.log('engineers');
  await a.evaluate(() => {
    const g = window.__game, b = g.world.baseCenter(0);
    g.me.x = (b.padX0 + b.padX1) / 2 - b.side; g.me.y = b.y + 14; g.me.vx = g.me.vy = 0; g.me.rot = 0; g.me.passengers = 3; g.me.hp = g.me.maxHp;
    g.cam[0] = g.me.x; g.cam[1] = g.me.y;
  });
  await a.keyboard.down('KeyS'); await sleep(1500); await a.keyboard.up('KeyS');
  await sleep(6000);
  const eng = await a.evaluate(() => {
    const g = window.__game, base = g.ents.get('0:0');
    return { roster: base.roster, idle: base.idle, civs: base.civs, out: base.crew().length, guns: base.guns().map((x) => x.hp), pass: g.me.passengers };
  });
  ok(eng.pass === 0 && eng.roster + eng.civs === 5, 'rescued civilians stay in the hangar (civilians + engineers)', JSON.stringify(eng));
  ok(eng.civs > 0 || eng.roster > 2, 'sheltering civilians volunteer as engineers when there is work');
  ok(eng.guns.some((h) => h > 0), 'engineers start building artillery');
  await a.screenshot({ path: `${shots}/f2-engineers.png` });

  // finish the guns, crater the pad edge, watch it get rebuilt
  const dmg = await a.evaluate(() => {
    const g = window.__game, base = g.ents.get('0:0');
    for (const gun of base.guns()) gun.repair(gun.maxHp);
    const x = base.f.side < 0 ? base.f.slabX0 : base.f.slabX1 - 9, y = base.f.h - 2; // inner pad edge
    for (let i = 0; i < 4; i++) g.terrainDamage(x + i * 3, y, 4, 3);
    return g.world.damagedCells(0, 127, 200).length / 2;
  });
  await sleep(9000);
  const left = await a.evaluate(() => window.__game.world.damagedCells(0, 127, 200).length / 2);
  ok(dmg > 0 && left < dmg, 'engineers rebuild cratered ground', `damaged columns ${dmg} -> ${left}`);
  await a.screenshot({ path: `${shots}/f3-repair.png` });

  console.log('flak');
  const flak = await a.evaluate(async () => {
    const g = window.__game, { Drone } = await import('/src/entities.js');
    const gun = g.ents.get('0:0').guns()[0];
    const d = new Drone(g, 'testdrone', 0, gun.x + 90);
    d.y = gun.y + 110; d.homeX = d.x;
    g.addEnt(d);
    window.__d = d;
    return { online: gun.online, hp: d.hp };
  });
  await sleep(7000);
  const flak2 = await a.evaluate(() => ({ hp: window.__d.hp, dead: window.__d.dead }));
  ok(flak.online && (flak2.dead || flak2.hp < flak.hp), 'online artillery shoots drones down', JSON.stringify([flak, flak2]));
  await a.screenshot({ path: `${shots}/f4-flak.png` });

  console.log('artillery picks a clear arc');
  const arc = await a.evaluate(async () => {
    const g = window.__game, w = g.world, R = w.R, q = 1 / R, { Drone, Civ } = await import('/src/entities.js');
    const gun = g.ents.get('0:0').guns()[0];
    if (!gun.online) gun.repair(gun.maxHp);
    for (const e of [...g.activeEnts()]) if (e.type === 'tank' || e.type === 'drone') e.dead = true;
    const d = new Drone(g, 'arcdrone', 0, gun.x - 150);
    d.y = gun.y + 30; d.homeX = d.x; d.update = () => {}; // parked target
    g.addEnt(d);
    const flat = gun.plan();
    // rock wall between them, well above the flat line of fire
    const wx = gun.x - 70, wallTop = gun.y + 60, put = (x0, x1, y0, y1, m) => {
      for (let cy = Math.floor(y0 * R); cy < y1 * R; cy++) for (let cx = Math.floor(x0 * R); cx < x1 * R; cx++) {
        const [c, i] = w._cell(cx * q, cy * q); c.data[i] = m; c.dirty = true;
      }
    };
    put(wx - 2, wx + 2, w.heightAt(wx) - 2, wallTop, 2);
    const walled = gun.plan();
    const cells = () => { let n = 0; for (let cy = Math.floor((wallTop - 20) * R); cy < wallTop * R; cy++) for (let cx = Math.floor((wx - 2) * R); cx < (wx + 2) * R; cx++) n += w.get(cx * q, cy * q) ? 1 : 0; return n; };
    const before = cells(), hp0 = d.hp;
    g.me.x = gun.x + 30; g.me.y = gun.y + 120; // hover over home: don't wake enemies elsewhere
    // lofted flak flies ~3.7 s and the first shot waits on reload/slew: allow a few bursts
    for (let i = 0; i < 60 * 10 && !d.dead; i++) g.update(1 / 60, {});
    const res = { flatHigh: flat && flat.high, walledHigh: walled && walled.high, hp0, hp1: d.hp, dead: !!d.dead, wallLost: before - cells() };
    // box the drone in: no arc reaches it, so the gun holds its fire
    const d2 = new Drone(g, 'boxdrone', 0, gun.x - 150);
    d2.y = gun.y + 30; d2.update = () => {}; g.addEnt(d2);
    d.dead = true;
    put(d2.x - 12, d2.x + 12, d2.y + 10, d2.y + 14, 2);
    put(d2.x - 14, d2.x - 10, w.heightAt(d2.x - 12) - 2, d2.y + 14, 2);
    put(d2.x + 10, d2.x + 14, w.heightAt(d2.x + 12) - 2, d2.y + 14, 2);
    res.boxed = gun.plan() === null;
    d2.dead = true;
    put(d2.x - 14, d2.x + 14, d2.y + 10, d2.y + 14, 0); // tidy up the box
    put(d2.x - 14, d2.x - 10, w.heightAt(d2.x - 12) - 2, d2.y + 14, 0);
    put(d2.x + 10, d2.x + 14, w.heightAt(d2.x + 12) - 2, d2.y + 14, 0);
    put(wx - 2, wx + 2, w.heightAt(wx) - 2, wallTop, 0);
    // a target with a civilian right under its burst point: hold that shot
    const d3 = new Drone(g, 'lowdrone', 0, gun.x - 150);
    d3.y = gun.y + 30; d3.update = () => {}; g.addEnt(d3);
    res.lowShot = !!gun.plan();
    const cv = new Civ(g, 'undercv', 0, d3.x + 2, d3.y - 6, 1); cv.state = Civ.STATE.IDLE; g.addEnt(cv);
    res.spares = gun.plan() === null;
    g.removeEnt(cv); g.removeEnt(d3); g.removeEnt(d2); g.removeEnt(d);
    return res;
  });
  ok(arc.flatHigh === false, 'artillery uses the flat arc when the line is clear', JSON.stringify(arc));
  ok(arc.walledHigh === true && (arc.dead || arc.hp1 < arc.hp0) && arc.wallLost === 0, 'artillery lobs over a wall instead of shelling it', JSON.stringify(arc));
  ok(arc.boxed, 'artillery holds fire when no arc reaches the target', JSON.stringify(arc));
  ok(arc.lowShot && arc.spares, 'artillery holds a shot that would burst on civilians', JSON.stringify(arc));

  console.log('particles');
  const parts = await a.evaluate(() => {
    const g = window.__game, P = g.particles;
    for (let i = 0; i < 400; i++) g.dustPuff(g.me.x, g.me.y, 20);
    return { dust: P.live[1], cap: P.cap[1] };
  });
  ok(parts.dust <= parts.cap, 'dust stays within its budget', JSON.stringify(parts));
  const wall = await a.evaluate(async () => {
    const { Particles, PK } = await import('/src/particles.js');
    const P = new Particles(100), world = { solid: (x, y) => x >= 10 || y < 0 };
    P.spawn(PK.DEBRIS, 9.5, 50, 20, 0, 5, 1, 1, 1, 1, 1, 70, 0.4);
    for (let i = 0; i < 60; i++) P.update(1 / 60, world);
    const y1 = P.y[0];
    for (let i = 0; i < 120; i++) P.update(1 / 60, world);
    return { y1, y2: P.y[0], x: P.x[0] };
  });
  ok(wall.y1 < 30 && wall.y2 < 1 && wall.x < 10, 'debris hitting a wall slides down and rests on the floor', JSON.stringify(wall));

  console.log('speed vs altitude');
  const speeds = await a.evaluate(() => {
    const g = window.__game, me = g.me, w = g.world;
    const run = (above, absY) => {
      me.x = 30 * 128; me.vx = 0; me.rot = 0; me.facing = 1; me.turn = 1; me.dead = false;
      let top = 0;
      for (let i = 0; i < 480; i++) {
        const y = absY ?? w.heightAt(me.x) + above;
        me.y = y; me.vy = 0;
        me.update(1 / 60, { mx: me.x + 100, my: me.y - 100 });
        top = Math.max(top, me.vx);
      }
      return +top.toFixed(1);
    };
    // strip terrain hazards: fly over a long flat imaginary floor
    const solid = w.solid.bind(w); w.solid = (x, y) => y < 0;
    const hb = w.heightAt.bind(w); w.heightAt = () => 40;
    const out = { ground8: run(8), low40: run(40), y200: run(null, 200), y300: run(null, 300), y400: run(null, 400) };
    w.solid = solid; w.heightAt = hb;
    return out;
  });
  const sv = Object.values(speeds);
  ok(sv.every((v, i) => i === 0 || v < sv[i - 1]), 'top speed falls steadily with altitude (lowest racer is fastest)', JSON.stringify(speeds));

  console.log('doors at head height');
  const door = await a.evaluate(async () => {
    const g = window.__game, me = g.me, w = g.world, { Civ } = await import('/src/entities.js');
    // flat open ground with no buildings around (the base pad, beside the hangar)
    const b = g.ents.get('0:0'), x = (b.f.padX0 + b.f.padX1) / 2 - 5 * b.f.side;
    me.x = x; me.passengers = 0; me.rot = 0; me.vx = me.vy = 0; me.dead = false; me.hp = me.maxHp;
    const gy = w.groundBelow(x, w.heightAt(x) + 5, 6, 20);
    const c = new Civ(g, 'doorciv', 0, x - 10 * b.f.side, gy, 0); // away from the hangar
    c.state = Civ.STATE.IDLE; g.addEnt(c);
    // what happened to the civilian / passengers, for the failure message
    const log = [], wrap = (k) => { const f = g[k]; g[k] = function (...args) { log.push(`${k}@${i}`); return f.apply(this, args); }; return () => { g[k] = f; }; };
    let i = 0;
    const unwrap = ['board', 'boardMe', 'rescued', 'paradrop', 'civShelter', 'civCrushed', 'heliDie', 'removeEnt', 'damageHeli'].map(wrap);
    let open = false;
    for (; i < 300; i++) {
      // skids 5 above the ground: hovering, not landed, doors in reach (clearance <= 6),
      // and clear of the pad's unload band (|skids - pad| < 4), which would take the passenger off again
      me.y = gy + me.mask.h / 2 + 5; me.vy = 0;
      // the renderer's camera (which maps the cursor to the world) only moves on
      // rendered frames: pin it here, or the cursor lands wherever the last test
      // left the view and pitches the heli past the door limit
      g.cam[0] = me.x; g.cam[1] = me.y; g.r.setCamera(me.x, me.y);
      g.update(1 / 60, { sx: innerWidth * 0.75, sy: innerHeight / 2 });
      open = open || me.doorOpen;
    }
    unwrap.forEach((u) => u());
    return { log: log.slice(0, 12).join(' '), open, landed: me.landed, passengers: me.passengers, clearance: +me.clearance.toFixed(2), civ: g.ents.has('doorciv') ? [+(c.x - me.x).toFixed(1), +(c.y - gy).toFixed(1), c.state, c.lowering ? 'lower' : c.climbing ? 'climb' : c.digT > 0 ? 'dig' : ''] : 'gone', skid: +(me.skidY - gy).toFixed(1) };
  });
  ok(door.open && !door.landed && door.passengers === 1, 'civilian boards a hovering heli at head height', JSON.stringify(door));

  console.log('parachute drop');
  const para = await a.evaluate(async () => {
    const g = window.__game, me = g.me, w = g.world;
    const b = w.nearestBase(0), base = g.ents.get('0:0'), padC = (b.padX0 + b.padX1) / 2;
    g.gameOver = false; g.lives = 3; me.dead = false; me.hp = me.maxHp; me.rot = 0; me.vx = me.vy = 0;
    // the stick jumps from 50 out, past the pad's open end (the hangar is at the other)
    const hold = (alt, n, input, x = padC - 50 * b.side) => { for (let i = 0; i < n; i++) {
      me.x = x; me.y = w.heightAt(me.x) + me.mask.h / 2 + alt; me.vx = me.vy = 0;
      g.cam[0] = me.x; g.cam[1] = me.y; g.update(1 / 60, { sx: innerWidth * 0.75, sy: innerHeight / 2, ...input });
    } };
    g.homeCivs.length = 0; // unloaded civilians from earlier tests still walking in
    // too low: nobody jumps
    me.passengers = 2; g.toasts.length = 0;
    hold(8, 30, { drop: true }, padC); // over the pad: clear of the guns, which would lift the skids
    const low = { passengers: me.passengers, toast: g.toasts.map((t) => t.text) };
    // at height: a stick of three
    hold(45, 10, {});
    me.passengers = 3;
    const civs0 = base.civs + base.roster;
    hold(45, 70, { drop: true });
    const jumped = 3 - me.passengers, chutes = g.homeCivs.filter((c) => c.state === 6);
    let maxChute = 0, lands = [], dead = 0;
    for (let i = 0; i < 60 * 25 && g.homeCivs.length; i++) {
      for (const c of g.homeCivs) { maxChute = Math.max(maxChute, c.chute || 0); if (c.state === 5 && c.landedAt === undefined) { c.landedAt = c.x; lands.push(+(c.x - padC).toFixed(1)); } }
      dead += g.homeCivs.filter((c) => c.state === 4).length;
      hold(45, 1, {});
    }
    return { low, jumped, chutes: chutes.length, maxChute, lands, dead, left: g.homeCivs.length, gained: base.civs + base.roster - civs0, padHalf: (b.padX1 - b.padX0) / 2 };
  });
  ok(para.low.passengers === 2 && para.low.toast.includes('TOO LOW TO JUMP'), 'no parachute drop when too low', JSON.stringify(para.low));
  ok(para.jumped === 3 && para.maxChute === 1, 'C drops passengers who open their chutes', JSON.stringify(para));
  ok(para.lands.length === 3 && para.lands.every((x) => Math.abs(x) < para.padHalf + 8) && para.dead === 0, 'parachutists steer onto the base pad', JSON.stringify(para));
  ok(para.left === 0 && para.gained === 3, 'parachutists walk into the hangar', JSON.stringify(para));

  console.log('parachutists can be hit');
  const paraHit = await a.evaluate(() => {
    const g = window.__game, me = g.me, w = g.world;
    const b = w.nearestBase(0), base = g.ents.get('0:0'), padC = (b.padX0 + b.padX1) / 2;
    for (const e of [...g.activeEnts()]) if (e.type === 'tank' || e.type === 'drone') e.dead = true;
    g.gameOver = false; g.lives = 3; me.dead = false; me.crashed = false; me.hp = me.maxHp; me.rot = 0; me.vx = me.vy = 0;
    g.homeCivs.length = 0; g.projectiles.length = 0;
    const park = (x, alt) => { me.x = x; me.y = w.heightAt(x) + me.mask.h / 2 + alt; me.vx = me.vy = 0; g.cam[0] = me.x; g.cam[1] = me.y; };
    const step = () => { park(me.x, me.y - w.heightAt(me.x) - me.mask.h / 2); g.update(1 / 60, { sx: innerWidth * 0.75, sy: innerHeight / 2 }); };
    // a jumper hanging under an open canopy at x, alt above the ground
    const jumper = (x, alt) => {
      me.passengers = 1; g.paradrop(me, base);
      const c = g.homeCivs[g.homeCivs.length - 1];
      c.x = c.landX = x; c.y = w.heightAt(x) + alt; c.vx = 0; c.vy = -9; c.paraT = 2; c.chute = 1; c.sway = 0;
      return c;
    };
    const out = {};
    // bullet into the body
    park(padC + 200, 150); me.rotorSpeed = 0;
    let c = jumper(padC, 60), r0 = g.stats.rescued;
    g.fireProjectile({ k: 'b', x: c.x - 20, y: c.y + 3.5, vx: 300, vy: 0 });
    for (let i = 0; i < 10; i++) step();
    out.bullet = { state: c.state, rescued: g.stats.rescued - r0, bullets: g.projectiles.length };
    // tank shell bursts on the body
    c = jumper(padC, 60);
    g.fireProjectile({ k: 's', x: c.x - 20, y: c.y + 3.5, vx: 200, vy: 0 }, false);
    for (let i = 0; i < 10; i++) step();
    out.shell = c.state;
    // spinning rotor through the body
    c = jumper(padC, 80);
    park(c.x, 0); me.y = c.y + 3.5 - (me.mask.h / 2 + 0.3); me.rotorSpeed = 34; me.rot = 0;
    g.cam[1] = me.y; g.rotorStrikes();
    out.rotor = c.state;
    // rotor clips only the canopy: the chute is cut and they fall
    c = jumper(padC, 80);
    const top = c.y + 7 + 9; park(c.x + 25, 0); me.y = top + 1 - (me.mask.h / 2 + 0.3); me.rotorSpeed = 34; me.rot = 0; me.rot = 0;
    g.rotorStrikes();
    out.cutState = c.state; out.cut = !!c.cut;
    park(padC + 200, 150); me.rotorSpeed = 0;
    for (let i = 0; i < 60 * 8 && c.state === 6; i++) step();
    out.fallState = c.state;
    // a still rotor doesn't hurt
    c = jumper(padC, 80);
    park(c.x, 0); me.y = c.y + 3.5 - (me.mask.h / 2 + 0.3); me.rotorSpeed = 0; me.rot = 0;
    g.rotorStrikes();
    out.still = c.state;
    // base flak spares them
    c = jumper(padC, 80);
    g.explode(c.x + 2, c.y + 3, 0.8, true, true);
    out.flak = c.state;
    g.homeCivs.length = 0; g.projectiles.length = 0;
    return out;
  });
  ok(paraHit.bullet.state === 4 && paraHit.bullet.rescued === -1 && paraHit.bullet.bullets === 0, 'a bullet kills a parachutist (and stops)', JSON.stringify(paraHit));
  ok(paraHit.shell === 4, 'a tank shell kills a parachutist', JSON.stringify(paraHit));
  ok(paraHit.rotor === 4 && paraHit.still === 6, 'a spinning rotor kills a parachutist, a still one does not', JSON.stringify(paraHit));
  ok(paraHit.cutState === 6 && paraHit.cut && paraHit.fallState === 4, 'a rotor through the canopy shreds it and the jumper falls to death', JSON.stringify(paraHit));
  ok(paraHit.flak === 6, 'base flak spares parachutists', JSON.stringify(paraHit));

  console.log('shot-down heli falls and crashes');
  const crash = await a.evaluate(() => {
    const g = window.__game, me = g.me, w = g.world;
    const back = [me.x, me.y, g.cam[0], g.cam[1]]; // restored after: the respawn is at base 1, out of chunk 0's range
    g.gameOver = false; g.lives = 3; me.dead = false; me.crashed = false; me.hp = me.maxHp; me.rot = 0; me.passengers = 0;
    // open ground clear of the base (later tests use the ground near its guns)
    // and from enemies, which earlier real-time tests leave wherever they wandered
    let x = w.baseCenter(0).x + 700;
    // (and buildings: a prison roof there, once its chunk has spawned, catches the fall)
    const clear = (x) => ![...g.ents.values()].some((e) => !e.dead && Math.abs(e.x - x) < 80) &&
      ![...Array(31)].some((_, i) => { for (let y = w.heightAt(x + i * 2 - 30); y < w.heightAt(x) + 130; y += 2) if (g.structAt(x + i * 2 - 30, y)) return true; return false; });
    while (!clear(x)) x += 40;
    me.x = x; me.y = w.heightAt(x) + 120; me.vx = me.vy = 0;
    g.cam[0] = me.x; g.cam[1] = me.y; g.wrecks.length = 0;
    // step only the heli, wrecks and particles: the rest of the world stays put for later tests
    const step = () => {
      me.update(1 / 60, {}); for (const wr of g.wrecks) wr.update(1 / 60);
      g.particles.update(1 / 60, w); g.cam[0] = me.x; g.cam[1] = me.y;
    };
    g.damageHeli(me, me.x, me.y, 1, 500);
    const y0 = me.y, rot0 = me.rot, lives = g.lives;
    let fallFrames = 0, minAlt = Infinity;
    for (let i = 0; i < 60 * 15 && !me.crashed; i++) { step(); fallFrames++; minAlt = Math.min(minAlt, me.y - w.heightAt(me.x)); }
    // height above the highest ground under its span: on a slope the tilted heli's
    // low end strikes ground well above the surface under its centre
    const span = me.mask.w / 2 + 2, top = (x) => { let h = -Infinity; for (let d = -span; d <= span; d++) h = Math.max(h, w.heightAt(x + d)); return h; };
    const wr = g.wrecks[0], crashY = wr && wr.y, crashAlt = wr && +(wr.y - top(wr.x)).toFixed(1);
    for (let i = 0; i < 60 * 2; i++) step();
    const smoke = g.particles.live[1];
    // a wreck can take a few more seconds to slide down a crater wall: step it
    // alone (the heli's respawn timing below is unchanged) until it stays put
    let still = 0;
    for (let i = 0; wr && i < 60 * 15 && still < 30; i++) { const p = [wr.x, wr.y, wr.rot]; wr.update(1 / 60); still = p[0] === wr.x && p[1] === wr.y && p[2] === wr.rot ? still + 1 : 0; }
    // heightAt is the original surface (craters not included); a 41-long wreck
    // bridging its crater or a dip rests with its centre up to ~half its length above it
    const settled = wr && { alt: +(wr.y - w.heightAt(wr.x)).toFixed(1), rot: +Math.cos(wr.rot).toFixed(2), sunk: +(crashY - wr.y).toFixed(1), still, held: wr.collide(wr.x, wr.y - 0.5, wr.rot).n };
    const respawned = (() => { for (let i = 0; i < 60 * 3; i++) step(); return !me.dead; })();
    [me.x, me.y, g.cam[0], g.cam[1]] = back; me.vx = me.vy = 0; g.lives = 3;
    return { fell: +(y0 - (crashY ?? y0)).toFixed(1), crashAlt, reach: +(me.mask.w / 2 + 2).toFixed(1), fallFrames, spun: +Math.abs(wr ? wr.rot - rot0 : 0).toFixed(2), wrecks: g.wrecks.length, settled, smoke, lives, respawned, stillWreck: g.wrecks.length };
  });
  // spinning, it can strike nose or tail first: the centre is then up to half its length up
  ok(crash.fallFrames > 60 && crash.fell > 90 && crash.crashAlt < crash.reach && crash.spun > 0.3, 'shot-down heli falls out of the sky, spinning', JSON.stringify(crash));
  ok(crash.wrecks === 1 && crash.settled && crash.settled.still >= 30 && crash.settled.held > 0 && Math.abs(crash.settled.alt) < crash.reach && crash.smoke > 20, 'crash leaves a smoking wreck on the ground', JSON.stringify(crash));
  ok(crash.respawned && crash.stillWreck === 1 && crash.lives === 2, 'heli respawns after the crash; the wreck stays', JSON.stringify(crash));

  console.log('civilians spot enemies for the minimap');
  const spot = await a.evaluate(async () => {
    const g = window.__game, w = g.world, { Civ, Tank } = await import('/src/entities.js');
    const tx = 12 * 128 + 40, t = new Tank(g, 'spottank', 12, tx);
    g.addEnt(t);
    const shown = () => g.mapEnemies(10).some((m) => m.e === t); // radar 10: only civilians can report it
    const alone = shown();
    const c = new Civ(g, 'spotter', 12, tx - 90, w.groundBelow(tx - 90, w.heightAt(tx - 90) + 30, 0, 80), 1);
    c.state = Civ.STATE.IDLE; g.addEnt(c);
    const near = shown();
    c.x = tx - 400; const far = shown();
    c.x = tx - 90; c.state = Civ.STATE.GONE; const inside = shown();
    g.removeEnt(c); g.removeEnt(t);
    return { alone, near, far, inside };
  });
  ok(!spot.alone && spot.near, 'an enemy near a civilian in the open shows on the minimap', JSON.stringify(spot));
  ok(!spot.far && !spot.inside, 'civilians far away or under cover report nothing', JSON.stringify(spot));

  console.log('tanks vs artillery');
  const duel = await a.evaluate(async () => {
    const g = window.__game, w = g.world, { Tank } = await import('/src/entities.js');
    // a tank's own shell bursting beside it doesn't hurt it (or other tanks)
    const tx = 30 * 128 + 60, t = new Tank(g, 'selfshell', 30, tx); g.addEnt(t);
    const hp0 = t.hp;
    g.projectiles = [];
    g.fireProjectile({ k: 's', x: t.x + 6, y: t.y + 8, vx: 0, vy: -40 }, true);
    for (let i = 0; i < 60 && g.projectiles.length; i++) g.updateProjectiles(1 / 60);
    const selfSafe = t.hp === hp0;
    g.removeEnt(t);
    // the home gun fires HE at a tank, even one below it (barrel depression)
    // pick the gun and outward side (away from the hangar) with the lowest real ground in reach
    const home = g.ents.get('0:0');
    let gun = null, lowX = 0, best = -Infinity;
    for (const gg of home.guns()) {
      const out = gg.x < home.x ? -1 : 1;
      for (let k = 60; k <= 200; k += 4) { const x = gg.x + out * k, drop = gg.pivot[1] - w.groundBelow(x, 250, 0, 250); if (drop > best) { best = drop; gun = gg; lowX = x; } }
    }
    if (!gun.online) gun.repair(gun.maxHp);
    for (const e of [...g.activeEnts()]) if (e.type === 'tank' || e.type === 'drone') e.dead = true;
    const t2 = new Tank(g, 'lowtank', 0, lowX); t2.update = () => {}; g.addEnt(t2);
    // the gun holds fire with civilians/engineers near the burst: clear any that wandered over
    for (const e of [...g.ents.values()]) if ((e.type === 'eng' || e.type === 'civ') && Math.abs(e.x - t2.x) < 40) g.removeEnt(e);
    g.homeCivs = g.homeCivs.filter((c) => Math.abs(c.x - t2.x) >= 40);
    gun.planT = 0; gun.reload = 0;
    const kinds = []; const fp = g.fireProjectile.bind(g);
    g.fireProjectile = (pp, auth) => { kinds.push(pp.k); return fp(pp, auth); };
    for (let i = 0; i < 120 && !kinds.length; i++) gun.update(1 / 60);
    g.fireProjectile = fp;
    const plan = gun.shot, friends = [...g.activeEnts()].filter((e) => (e.type === 'civ' || e.type === 'eng') && Math.abs(e.x - t2.x) < 40).length;
    g.removeEnt(t2);
    const [px, py] = gun.pivot;
    return { selfSafe, kinds, drop: +(py - t2.y).toFixed(1), dist: +(t2.x - px).toFixed(0), below: plan ? +(Math.sin(plan.goal)).toFixed(2) : null, friends };
  });
  ok(duel.selfSafe, "a tank's own shell doesn't damage it", JSON.stringify(duel));
  ok(duel.kinds[0] === 'h', 'artillery fires HE at tanks', JSON.stringify(duel));
  ok(duel.drop > 5 && duel.below !== null && duel.below < 0.12, 'artillery can aim down at a tank below it', JSON.stringify(duel));

  console.log('base control');
  const ctl = await a.evaluate(async () => {
    const g = window.__game, c1 = g.world.baseChunk(1);
    g.spawnChunkEnts(c1);
    const b1 = g.ents.get(`${c1}:0`), before = g.controlledBases();
    const saved = [b1.civs, b1.roster];
    b1.civs = 0; b1.roster = 0; g.trackControl();
    g.toasts.length = 0;
    g.recruit(c1); g.trackControl();
    const after = g.controlledBases(), toasts = g.toasts.map((t) => t.text);
    b1.civs = 0; g.trackControl();
    const lost = g.toasts.map((t) => t.text);
    [b1.civs, b1.roster] = saved; g.trackControl();
    return { before, after, toasts, lost, hud: document.getElementById('held').textContent };
  });
  ok(ctl.before.includes(0) && ctl.after.includes(1) && ctl.toasts.includes('BASE 1 SECURED'), 'a base with civilians counts as held', JSON.stringify(ctl));
  ok(ctl.lost.includes('BASE 1 LOST') && /\d+ held/.test(ctl.hud), 'losing everyone loses the base; HUD shows the count', JSON.stringify(ctl));

  console.log('base spacing');
  const spacing = await a.evaluate(async () => {
    const { World } = await import('/src/world.js'), w = window.__game.world;
    const baseChunk = (i) => w.baseChunk(i), baseIndexAt = (ci) => w.baseIndexAt(ci);
    const gaps = [], at = [];
    for (let i = 1; i <= 8; i++) { gaps.push(baseChunk(i) - baseChunk(i - 1)); at.push(baseIndexAt(baseChunk(i)) === i && baseIndexAt(-baseChunk(i)) === -i && baseIndexAt(baseChunk(i) + 1) === null); }
    const hits = [-5, -2, 0, 1, 3, 6].every((i) => w.nearestBase(w.baseCenter(i).x + 30).index === i && w.features(baseChunk(i))[0].type === 'base');
    const other = new World(1, w.terrain === 'hilly' ? 'classic' : 'hilly');
    const ext = (W) => { const r = []; for (let i = 1; i <= 8; i++) r.push(W.baseChunk(i) - W.baseChunk(i - 1)); return r; };
    const [rolling, hilly] = w.terrain === 'hilly' ? [ext(other), gaps] : [gaps, ext(other)];
    const lookups = [w, other].every((W) => [1, 2, 3, 5, 8].every((i) => W.baseIndexAt(W.baseChunk(i)) === i && W.baseIndexAt(W.baseChunk(i) - 1) === null));
    return { gaps, rolling, hilly, at: at.every(Boolean) && lookups, hits };
  });
  ok(spacing.gaps[0] === 4 && spacing.gaps.every((g, i) => i === 0 || g > spacing.gaps[i - 1]), 'bases start close and spread out with distance', JSON.stringify(spacing));
  ok(spacing.rolling.every((g, i) => g === 4 + i) && spacing.hilly.every((g, i) => g === 4 + 2 * i), 'rolling bases spread slower than hilly', JSON.stringify(spacing));
  ok(spacing.at && spacing.hits, 'base lookups agree with placement on both sides', JSON.stringify(spacing));

  console.log('civilians walk into a nearby hangar');
  const shel = await a.evaluate(async () => {
    const g = window.__game, { Civ } = await import('/src/entities.js'), base = g.ents.get('0:0');
    g.me.x = 3 * 128; g.me.y = 200; // keep the heli out of the way
    const civs0 = base.civs, r0 = g.stats.rescued, x = base.doorX - 70 * base.f.side; // across the pad from the hangar
    // free civilians earlier tests left within walking range of any hangar would
    // shelter too and count as rescued (160 to walk in + 10 s of walking)
    const S = Civ.STATE, free = [S.OUT, S.IDLE, S.RUN];
    for (const e of [...g.ents.values()]) if (e.type === 'civ' && free.includes(e.state) && Math.abs(e.x - g.world.nearestBase(e.x).door) < 400) g.removeEnt(e);
    const c = new Civ(g, 'walker', 0, x, g.world.groundBelow(x, base.f.h + 5, 6, 30), 1);
    c.state = Civ.STATE.IDLE; g.addEnt(c);
    for (let i = 0; i < 600 && g.ents.has('walker'); i++) { g.cam[0] = base.x; g.update(1 / 60, { sx: 0, sy: 0 }); }
    return { gone: !g.ents.has('walker'), civs: base.civs + base.roster - (civs0 + base.roster), rescued: g.stats.rescued - r0 };
  });
  ok(shel.gone && shel.rescued === 1, 'civilian in range enters the hangar and counts as rescued', JSON.stringify(shel));
  // labels follow the rendered view: bring the heli (and camera) over the hangar and wait for a frame to draw one
  await a.evaluate(() => { const g = window.__game, b = g.ents.get('0:0'); g.me.x = b.x; g.me.y = b.f.h + 60; g.me.vx = g.me.vy = 0; g.cam[0] = b.x; g.cam[1] = g.me.y; });
  await a.waitForFunction(() => document.querySelector('.hangar'), null, { timeout: 10000 }).catch(() => {});
  const label = await a.evaluate(() => [...document.querySelectorAll('.hangar')].map((e) => e.textContent));
  ok(label.some((t) => /\d+ civ · \d+ eng/.test(t)), 'hangar shows civilian and engineer counts', JSON.stringify(label));

  console.log('empty gun is a concrete pad');
  const pad = await a.evaluate(async () => {
    const g = window.__game, { Gun } = await import('/src/entities.js'), c1 = g.world.baseChunk(1);
    const f = g.world.features(c1).find((f) => f.type === 'gun');
    const gun = new Gun(g, 'padgun', c1, f), m = gun.mask;
    m.rebuild();
    let low = 0, high = 0;
    for (let y = 0; y < m.ch; y++) for (let x = 0; x < m.cw; x++) if (m.pixels[(y * m.cw + x) * 4 + 3]) { if (y < m.r) low++; else high++; }
    return { low, high };
  });
  ok(pad.low > 0 && pad.high === 0, 'unbuilt gun shows only its concrete pad', JSON.stringify(pad));

  console.log('no floating terrain');
  const floaters = await a.evaluate(() => {
    const g = window.__game, w = g.world, R = w.R, q = 1 / R;
    const x = 6 * 128 + 40, y = w.heightAt(x) - 3;
    let seed = 1;
    for (let i = 0; i < 300; i++) { seed = (seed * 16807) % 2147483647; w.damage(x + (seed % 40) - 20, y + ((seed >> 8) % 16) - 8, 1.6, 1.5, seed); }
    for (let i = 0; i < 4; i++) w.damage(x - 20 + i * 14, y - 4, 7, 2.2, 99 + i);
    // independent check: flood fill a wide box, count cells in pockets touching neither edge nor bedrock
    const x0 = Math.floor((x - 50) * R), x1 = Math.ceil((x + 50) * R), y0 = Math.floor((y - 40) * R), y1 = Math.ceil((y + 40) * R);
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1, seen = new Uint8Array(bw * bh);
    const solid = (i) => w.solid((x0 + i % bw) * q, (y0 + ((i / bw) | 0)) * q);
    let floating = 0;
    for (let st = 0; st < bw * bh; st++) {
      if (seen[st] || !solid(st)) continue;
      const stack = [st], group = []; seen[st] = 1; let anchored = false;
      while (stack.length) {
        const i = stack.pop(), cx = i % bw, cy = (i / bw) | 0; group.push(i);
        if (cx === 0 || cy === 0 || cx === bw - 1 || cy === bh - 1 || w.get((x0 + cx) * q, (y0 + cy) * q) === 3) anchored = true;
        for (const j of [cx > 0 ? i - 1 : -1, cx < bw - 1 ? i + 1 : -1, cy > 0 ? i - bw : -1, cy < bh - 1 ? i + bw : -1]) if (j >= 0 && !seen[j] && solid(j)) { seen[j] = 1; stack.push(j); }
      }
      if (!anchored) floating += group.length;
    }
    // soil overhangs: soft cells (dirt 1, grass 5) with air below more than 3 units (+1 cell) from support along their row
    let overhang = 0;
    for (let cy = 1; cy < bh - 1; cy++) for (let cx = 0; cx < bw; cx++) {
      const m = w.get((x0 + cx) * q, (y0 + cy) * q);
      if ((m !== 1 && m !== 5) || w.solid((x0 + cx) * q, (y0 + cy - 1) * q)) continue;
      let near = Infinity;
      for (const dir of [-1, 1]) for (let k = 1; k < 40 * R; k++) {
        const xx = (x0 + cx + dir * k) * q, yy = (y0 + cy) * q;
        if (!w.solid(xx, yy)) break;
        const mm = w.get(xx, yy);
        if (w.solid(xx, yy - q) || (mm !== 1 && mm !== 5)) { near = Math.min(near, k); break; }
      }
      if (near > 3 * R) overhang++;
    }
    return { floating, overhang };
  });
  ok(floaters.floating === 0, 'cratering leaves no floating terrain', JSON.stringify(floaters));
  ok(floaters.overhang === 0, 'cratering leaves no long soil overhangs', JSON.stringify(floaters));

  console.log('civilians climb');
  const pit = await a.evaluate(async () => {
    const g = window.__game, w = g.world, R = w.R, q = 1 / R, { Civ } = await import('/src/entities.js');
    const x = 6 * 128 + 100, top = w.heightAt(x) + 1;
    // sheer-walled pit 10 wide, 9 deep (three times the walking step)
    for (let cy = Math.floor((top - 9) * R); cy < top * R; cy++) for (let cx = Math.floor((x - 5) * R); cx < (x + 5) * R; cx++) {
      const [c, i] = w._cell(cx * q, cy * q); c.data[i] = 0; c.dirty = true;
    }
    const c = new Civ(g, 'pitciv', 6, x, top - 9, 2);
    c.outX = x + 25; c.state = Civ.STATE.OUT;
    g.me.x = 2 * 128; g.me.y = 220;
    let out = false; // once out, it may wander back toward the edge
    for (let i = 0; i < 600; i++) { c.update(1 / 60); out = out || (c.x > x + 5 && c.y >= top - 0.6); }
    return { out, x: +(c.x - x).toFixed(1), y: +(c.y - top).toFixed(1), dead: c.state === Civ.STATE.DEAD };
  });
  ok(pit.out && !pit.dead, 'civilian scrambles out of a sheer pit', JSON.stringify(pit));

  const ledge = await a.evaluate(async () => {
    const g = window.__game, w = g.world, R = w.R, q = 1 / R, { Civ } = await import('/src/entities.js');
    const x = 6 * 128 + 70, top = w.heightAt(x) + 1;
    // a sheer 16-deep trench ahead, wider than a stride: deeper than a survivable jump
    for (let cy = Math.floor((top - 16) * R); cy < (top + 2) * R; cy++) for (let cx = Math.floor((x + 3) * R); cx < (x + 15) * R; cx++) {
      const [c, i] = w._cell(cx * q, cy * q); c.data[i] = 0; c.dirty = true;
    }
    const c = new Civ(g, 'dropciv', 6, x, w.groundBelow(x, top + 4, 0, 20), 1);
    c.outX = x + 9; c.state = Civ.STATE.OUT;
    let low = Infinity, lowered = false;
    for (let i = 0; i < 400; i++) { c.update(1 / 60); low = Math.min(low, c.y); lowered = lowered || !!c.lowering; }
    return { lowered, bottom: +(low - top).toFixed(1), dead: c.state === Civ.STATE.DEAD };
  });
  ok(ledge.lowered && ledge.bottom < -14 && !ledge.dead, 'civilian climbs down a deep drop instead of jumping', JSON.stringify(ledge));

  console.log('civilians wander');
  const amble = await a.evaluate(async () => {
    const g = window.__game, w = g.world, { Civ } = await import('/src/entities.js');
    const x0 = 12 * 128 + 40; // clear of the crater tests and out of reach of any hangar door (rolling bases at chunks 9, 15)
    g.me.x = x0 + 3000; g.me.y = 300; // no heli in sight: nobody stops to watch
    const cs = [];
    for (let k = 0; k < 6; k++) {
      const x = x0 + k * 3;
      const c = new Civ(g, `amble${k}`, 12, x, w.groundBelow(x, w.heightAt(x) + 30, 0, 80), k % 4);
      c.outX = c.homeX = x; c.state = Civ.STATE.IDLE;
      cs.push({ c, x0: x, min: x, max: x, dist: 0 });
    }
    for (let i = 0; i < 60 * 40; i++) for (const s of cs) {
      const px = s.c.x;
      s.c.update(1 / 60);
      s.dist += Math.abs(s.c.x - px); s.min = Math.min(s.min, s.c.x); s.max = Math.max(s.max, s.c.x);
    }
    const paces = cs.map((s) => s.c.pace);
    const door = w.nearestBase(x0).door, toward = Math.sign(door - x0);
    return {
      drift: cs.map((s) => +((s.c.x - s.x0) * toward).toFixed(1)),
      backward: +Math.max(...cs.map((s) => (toward > 0 ? s.x0 - s.min : s.max - s.x0))).toFixed(1),
      paces: paces.map((p) => +p.toFixed(2)),
      dist: cs.map((s) => Math.round(s.dist)),
      dead: cs.filter((s) => s.c.state === Civ.STATE.DEAD).length,
      spread: Math.max(...paces) - Math.min(...paces),
    };
  });
  ok(amble.dist.every((d) => d > 15) && amble.dead === 0, 'idle civilians wander around without hurting themselves', JSON.stringify(amble));
  ok(amble.drift.every((d) => d > 0) && amble.drift.reduce((x, y) => x + y) / amble.drift.length > 25 && amble.backward <= 22, 'wanderers drift toward the nearest base', JSON.stringify(amble));
  ok(amble.spread > 0.1 && amble.paces.every((p) => p >= 0.8 && p <= 1.2), 'civilians walk at individual paces', JSON.stringify(amble.paces));

  const roof = await a.evaluate(async () => {
    const g = window.__game, me = g.me, { Civ } = await import('/src/entities.js');
    let pr = null;
    for (let ci = 2; ci < 40 && !pr; ci++) g.world.features(ci).forEach((f, i) => { if (!pr && f.type === 'prison') { g.spawnChunkEnts(ci); pr = g.ents.get(`${ci}:${i}`); } });
    for (const e of [...g.activeEnts()]) if (e.type === 'tank' || e.type === 'drone') e.dead = true; // no fire during the check
    g.gameOver = false; g.lives = 3;
    me.facing = 1; me.turn = 1; me.sx = 1;
    me.x = pr.x + 4; me.y = pr.y + pr.mask.h / 2 + 12; me.vx = me.vy = 0; me.rot = 0; me.passengers = 0; me.hp = me.maxHp; me.dead = false;
    const c = new Civ(g, 'roofciv', pr.ci, pr.x - 18, pr.y - pr.mask.h / 2, 3);
    c.outX = c.x; c.state = Civ.STATE.IDLE; g.addEnt(c);
    let landedOnRoof = false;
    for (let i = 0; i < 900 && !me.passengers; i++) {
      g.cam[0] = me.x; g.cam[1] = me.y; g.r.setCamera(me.x, me.y); // renderer camera maps the cursor
      g.update(1 / 60, { sx: innerWidth * 0.95, sy: innerHeight * 0.5, down: i < 150 });
      landedOnRoof = landedOnRoof || (me.landed && me.skidY > pr.y);
    }
    return { landedOnRoof, passengers: me.passengers, civGone: !g.ents.has('roofciv') };
  });
  ok(roof.landedOnRoof && roof.passengers === 1, 'prisoner climbs onto the prison roof to board', JSON.stringify(roof));

  console.log('prison roof boarding');
  // helper: park the heli on a prison roof (optionally offset), civs at given offsets from the prison centre
  await a.evaluate(async () => {
    const { Civ } = await import('/src/entities.js');
    window.__roofSetup = (opts = {}) => {
      const g = window.__game, me = g.me;
      let pr = null, n = 0;
      for (let ci = 2; ci < 60 && !pr; ci++) g.world.features(ci).forEach((f, i) => { if (!pr && f.type === 'prison' && n++ === (opts.which || 0)) { g.spawnChunkEnts(ci); pr = g.ents.get(`${ci}:${i}`); } });
      for (const e of [...g.activeEnts()]) if (e.type === 'tank' || e.type === 'drone') e.dead = true;
      for (const e of [...g.ents.values()]) if (e.type === 'civ') g.removeEnt(e);
      g.gameOver = false; g.lives = 3;
      me.facing = 1; me.turn = 1; me.sx = 1; me.dead = false; me.hp = me.maxHp;
      me.x = pr.x + (opts.dx || 0); me.y = pr.y + pr.mask.h / 2 + 12; me.vx = me.vy = 0; me.rot = 0; me.passengers = opts.passengers || 0;
      const civs = (opts.civs || []).map((ox, k) => {
        const floor = pr.y - pr.mask.h / 2, gy = g.world.groundBelow(pr.x + ox, floor + 4, 0, 80) ?? floor; // on the real ground (earlier fire may have cratered it)
        const c = new Civ(g, `rc${k}`, pr.ci, pr.x + ox, gy, k % 4);
        c.outX = c.homeX = c.x; c.state = Civ.STATE.IDLE; g.addEnt(c); return c;
      });
      return { g, me, pr, civs };
    };
    window.__step = (g, me, input = {}) => {
      g.cam[0] = me.x; g.cam[1] = me.y; g.r.setCamera(me.x, me.y);
      g.update(1 / 60, { sx: innerWidth * 0.95, sy: innerHeight * 0.5, ...input });
    };
  });
  const settle = `for (let i = 0; i < 150; i++) __step(g, me, { down: true });`;

  const multi = await a.evaluate(`(() => { const { g, me, pr, civs } = __roofSetup({ civs: [-30, -20, 26, 34] }); ${settle}
    const onRoof = me.landed && me.skidY > pr.y; let i = 0;
    for (; i < 1500 && me.passengers < 4; i++) __step(g, me);
    return { onRoof, passengers: me.passengers, seconds: +(i / 60).toFixed(1), dead: civs.filter((c) => c.state === 4).length,
      civs: civs.filter((c) => g.ents.has(c.id)).map((c) => [+(c.x - pr.x).toFixed(1), +(c.y - pr.y).toFixed(1), c.state, c.ladder ? 'L' : '']) }; })()`);
  ok(multi.onRoof && multi.passengers === 4 && multi.dead === 0, 'four prisoners on both sides climb up and board in turn', JSON.stringify(multi));

  const edge = await a.evaluate(`(() => { const { g, me, pr } = __roofSetup({ dx: -3, civs: [-30] }); me.x = pr.x - 3; ${settle}
    for (let i = 0; i < 900 && !me.passengers; i++) __step(g, me);
    return { landed: me.landed, offset: +(me.x - pr.x).toFixed(1), passengers: me.passengers }; })()`);
  ok(edge.landed && edge.passengers === 1, 'boarding works with the heli parked off-centre on the roof', JSON.stringify(edge));

  const leave = await a.evaluate(`(() => { const { g, me, pr, civs } = __roofSetup({ civs: [-20] }); ${settle}
    const c = civs[0]; let peak = 0, i = 0;
    for (; i < 900 && !c.ladder; i++) __step(g, me);
    for (let k = 0; k < 20; k++) { __step(g, me); peak = Math.max(peak, c.y - (pr.y - pr.mask.h / 2)); }
    for (let k = 0; k < 120; k++) __step(g, me, { up: true });   // take off while they're on the wall
    for (let k = 0; k < 600; k++) __step(g, me);
    return { climbed: +peak.toFixed(1), backOnGround: +(c.y - (pr.y - pr.mask.h / 2)).toFixed(2), alive: c.state !== 4, aboard: me.passengers }; })()`);
  ok(leave.climbed > 2 && leave.alive && leave.aboard === 0 && leave.backOnGround <= 0.5, 'heli leaving mid-climb: civilian climbs back down unhurt', JSON.stringify(leave));

  const full = await a.evaluate(`(() => { const { g, me, pr, civs } = __roofSetup({ civs: [-20], passengers: 16 }); ${settle}
    let maxUp = 0; for (let i = 0; i < 400; i++) { __step(g, me); maxUp = Math.max(maxUp, civs[0].y - (pr.y - pr.mask.h / 2)); }
    return { passengers: me.passengers, maxUp: +maxUp.toFixed(1) }; })()`);
  ok(full.passengers === 16 && full.maxUp < 1, 'nobody climbs toward a full heli', JSON.stringify(full));

  const breach = await a.evaluate(`(() => { const { g, me, pr } = __roofSetup({ which: 1 }); ${settle}
    pr.hp = 0; let i = 0;
    for (; i < 2400 && me.passengers < pr.total; i++) __step(g, me);
    return { total: pr.total, passengers: me.passengers, seconds: +(i / 60).toFixed(1) }; })()`);
  ok(breach.passengers === breach.total, 'breaching the prison under a parked heli: every prisoner climbs up and boards', JSON.stringify(breach));

  const flakPr = await a.evaluate(`(() => { const { g, pr } = __roofSetup({ which: 2 });
    g.projectiles = []; g.fireProjectile({ k: 'a', x: pr.x - 40, y: pr.y, vx: 230, vy: 3, fuse: 3 }, true);
    let maxX = -1e9; for (let i = 0; i < 120; i++) { g.updateProjectiles(1 / 60); for (const p of g.projectiles) maxX = Math.max(maxX, p.x); }
    return { maxX: +(maxX - pr.x).toFixed(1), halfW: pr.mask.w / 2, left: g.projectiles.length }; })()`);
  ok(flakPr.left === 0 && flakPr.maxX < -flakPr.halfW + 2, 'artillery shells burst on a prison instead of passing through', JSON.stringify(flakPr));

  console.log('3D sound');
  // Chromium's offline render waits for its HRTF database, whose load now and then
  // never finishes; that renderer process then hangs every later HRTF render (it
  // hung CI runs until the job timeout). Warm the database with a short render on
  // a page of its own and keep that context alive; if the warm-up stalls, retry in
  // a fresh browser context, which gets a fresh renderer process.
  let soundPage = null, sctx = null;
  for (let tries = 0; tries < 5 && !soundPage; tries++) {
    sctx = await browser.newContext({ viewport: { width: 640, height: 360 } });
    const p = await sctx.newPage();
    p.on('pageerror', (e) => errors.push(`sound: ${e.message}`));
    await p.goto(URL + `?res=${RES}`);
    const warm = await p.evaluate(() => {
      const ctx = new OfflineAudioContext(2, 4800, 48000), pan = ctx.createPanner(), o = ctx.createOscillator();
      pan.panningModel = 'HRTF'; o.connect(pan).connect(ctx.destination); o.start();
      window.__hrtfWarm = ctx; // a loaded database stays shared while a context holds it
      return Promise.race([ctx.startRendering().then(() => true), new Promise((r) => setTimeout(() => r(false), 5000))]);
    });
    if (warm) soundPage = p; else { console.log(`  (HRTF database load stalled, fresh renderer: try ${tries + 2})`); await sctx.close(); }
  }
  if (!soundPage) throw new Error('HRTF database never loaded in 5 renderer processes');
  const snd = await soundPage.evaluate(async () => {
    const { Sound } = await import('/src/audio.js'), SR = 48000;
    // render one deterministic sawtooth blip from (x, y) with the listener at 0,0
    const render = async (x, y, rotor = null) => {
      const ctx = new OfflineAudioContext(2, SR * 1.5, SR);
      const s = new Sound(); s.init(ctx); s.listen(0, 0, 180);
      if (rotor) s.setRotor(1, 20, ...rotor);
      else { const [o, t] = s._out(x, y, 0.6); s._tone(o, t, 0.2, 'sawtooth', 300, 300, 0.8); }
      const b = await Promise.race([ctx.startRendering(), new Promise((r) => setTimeout(() => r(null), 15000))]);
      if (!b) throw new Error('OfflineAudioContext.startRendering hung after the HRTF warm-up');
      const L = b.getChannelData(0), R = b.getChannelData(1);
      let el = 0, er = 0, onset = -1;
      for (let i = 0; i < L.length; i++) { el += L[i] ** 2; er += R[i] ** 2; if (onset < 0 && Math.abs(L[i]) + Math.abs(R[i]) > 1e-3) onset = i / SR; }
      return { el, er, onset, L };
    };
    const left = await render(-150, 0), right = await render(150, 0), near = await render(20, 0), far = await render(600, 0);
    const up = await render(0, 100), down = await render(0, -100);
    let diff = 0; for (let i = 0; i < up.L.length; i++) diff += (up.L[i] - down.L[i]) ** 2;
    const rl = await render(0, 0, [-150, 0]), rr = await render(0, 0, [150, 0]);
    const r = (v) => +v.toFixed(3);
    return { left: r(left.el / left.er), right: r(right.er / right.el), near: r(near.onset), far: r(far.onset), vertical: r(diff / up.el), rotor: [r(rl.el / rl.er), r(rr.er / rr.el)] };
  });
  await sctx.close();
  ok(snd.left > 2 && snd.right > 2, 'sounds pan to the side they come from', JSON.stringify(snd));
  ok(snd.near < 0.05 && Math.abs(snd.far - 600 / 686) < 0.05, 'distant sounds arrive after a speed-of-sound delay', JSON.stringify(snd));
  ok(snd.vertical > 0.01, 'sounds above and below the listener are rendered differently (HRTF elevation)', JSON.stringify(snd));
  ok(snd.rotor[0] > 1.5 && snd.rotor[1] > 1.5, 'own rotor follows the heli around the listener', JSON.stringify(snd));

  console.log('steel sparks');
  const spk = await a.evaluate(async () => {
    const g = window.__game, P = g.particles, { PK } = await import('/src/particles.js'), { Tank } = await import('/src/entities.js');
    const hot = () => { const r = []; for (let i = 0; i < P.n; i++) if (P.kind[i] === PK.SPARK && P.hot[i]) r.push(i); return r; };
    const clearP = () => { while (P.n) P._kill(P.n - 1); };
    // a round arriving from the left (moving +x) hits a tank: sparks spray back left
    const t = new Tank(g, 'sparktank', 30, 30 * 128 + 60); g.addEnt(t);
    clearP();
    g.hitEntity(t, t.x, t.y, 0, 1.3, [300, -20]);
    const hs = hot(), back = hs.filter((i) => P.vx[i] < 0).length;
    P.build(); const drawn = P.counts[PK.SPARK];
    g.removeEnt(t);
    // skids grinding along a steel building (the home hangar roof)
    clearP();
    const me = g.me, base = g.ents.get('0:0'), top = base.y + base.mask.h / 2;
    base.mask.reset(); // earlier tests shoot holes in the home hangar
    me.x = base.x; me.y = top + 30; g.cam[0] = base.x; g.cam[1] = base.y; // make home active so the hangar is solid
    for (let f = 0; f < 3; f++) await new Promise(requestAnimationFrame);
    let grind = 0;
    me.x = base.x - 12; me.y = top + (me.y - me.skidY) + 1; me.vx = 25; me.vy = 0; me.rot = 0; me.dead = false;
    for (let k = 0; k < 40; k++) { me.vx = Math.max(me.vx, 20); me.update(1 / 60, { mx: me.x + 50, my: me.y, down: true }); grind = Math.max(grind, hot().length); }
    const fb = me.collide(me.x, me.y - 0.4, me.rot);
    return { sparks: hs.length, back, drawn, grind, end: [+(me.skidY - top).toFixed(2), +me.vx.toFixed(1), fb.n, fb.steel, me.dead, +me.rot.toFixed(2), me.rotorSpeed | 0, P.n, P.live.join('/')] };
  });
  ok(spk.sparks >= 12 && spk.back / spk.sparks > 0.85, 'steel hit sparks spray back toward the shooter', JSON.stringify(spk));
  ok(spk.drawn >= spk.sparks * 4, 'hot sparks draw as streaks', JSON.stringify(spk));
  ok(spk.grind > 0, 'skids grinding on a steel roof throw sparks', JSON.stringify(spk));

  console.log('digging out');
  const dig = await a.evaluate(async () => {
    const g = window.__game, w = g.world, R = w.R, q = 1 / R, { Civ, Eng } = await import('/src/entities.js');
    const clear = (xa, xb, ya, yb) => { for (let cy = Math.floor(ya * R); cy < yb * R; cy++) for (let cx = Math.floor(xa * R); cx < xb * R; cx++) { const [c, i] = w._cell(cx * q, cy * q); c.data[i] = 0; c.dirty = true; } };
    g.me.x = 2 * 128; g.me.y = 230;
    const out = {};
    // 1) pit 20 deep: too tall to climb (12) -> stair-dig out
    const x1 = 19 * 128 + 32, top1 = w.heightAt(x1) + 1; // out of reach of any hangar door, level ground at outX
    clear(x1 - 4, x1 + 4, top1 - 20, top1);
    const c1 = new Civ(g, 'digpit', 19, x1, top1 - 20, 0); c1.outX = x1 + 30; c1.state = Civ.STATE.OUT;
    let t = 0; for (; t < 60 * 40 && !(c1.x > x1 + 6 && c1.y >= top1 - 3); t++) c1.update(1 / 60);
    out.pit = { out: c1.x > x1 + 6 && c1.y >= top1 - 3, seconds: +(t / 60).toFixed(1), dead: c1.state === 4 };
    // 2) low tunnel (4 high): no headroom to climb the end wall -> dig through
    const x2 = 7 * 128 + 50, top2 = w.heightAt(x2) + 1, fy = top2 - 15;
    clear(x2 - 3, x2 + 6, fy, fy + 4);
    const c2 = new Civ(g, 'digtun', 7, x2, fy, 1); c2.outX = x2 + 40; c2.state = Civ.STATE.OUT;
    for (t = 0; t < 60 * 40 && c2.x < x2 + 14; t++) c2.update(1 / 60);
    out.tunnel = { through: c2.x >= x2 + 14, seconds: +(t / 60).toFixed(1), dead: c2.state === 4 };
    // 3) engineer at base 0 trapped in a pit deeper than a climb, heading home
    const base = g.ents.get('0:0'), x3 = base.f.x1 + 10, top3 = w.heightAt(x3) + 1;
    clear(x3 - 4, x3 + 4, top3 - 18, top3);
    const e = new Eng(g, '0:0/etest', 0, x3, top3 - 18, 0, '0:0'); e.state = 12; g.addEnt(e);
    const idle0 = base.idle;
    for (t = 0; t < 60 * 40 && g.ents.has('0:0/etest'); t++) e.update(1 / 60);
    out.eng = { home: !g.ents.has('0:0/etest') && base.idle === idle0 + 1, seconds: +(t / 60).toFixed(1), dead: e.state === 4 };
    return out;
  });
  ok(dig.pit.out && !dig.pit.dead, 'civilian digs a stair out of a pit too deep to climb', JSON.stringify(dig.pit));
  ok(dig.tunnel.through && !dig.tunnel.dead, 'civilian digs through a blocker with no headroom', JSON.stringify(dig.tunnel));
  ok(dig.eng.home && !dig.eng.dead, 'engineer digs out of a deep pit and gets home', JSON.stringify(dig.eng));

  console.log('trees and bushes');
  const veg = await a.evaluate(async () => {
    const g = window.__game, w = g.world, me = g.me, { World, MAT, isVeg } = await import('/src/world.js');
    let total = 0, inBase = 0;
    for (let ci = -20; ci <= 20; ci++) { const v = w.vegetation(ci); total += v.length; if (w.baseIndexAt(ci) !== null) inBase += v.length; }
    // a broadleaf tree with its crown well clear of the ground
    let t = null;
    for (let ci = 60; !t && ci < 160; ci++) if (!w.chunks.has(ci)) t = w.vegetation(ci).find((v) => v.kind === 'tree' && v.h > 15); // a chunk no earlier test touched
    const g0 = w.heightAt(t.x) + 1, R = w.R;
    const count = () => { let n = 0; for (let y = g0; y < g0 + t.h + t.w * 1.2; y += 1 / R) for (let x = t.x - t.w * 1.8; x <= t.x + t.w * 1.8; x += 1 / R) if (isVeg(w.get(x, y))) n++; return n; };
    const trunk = w.get(t.x, g0 + 3), crownY = g0 + t.h + t.w * 0.25;
    const solid = w.solid(t.x, g0 + 3) || w.solid(t.x, crownY);
    const same = (() => { const o = new World(1234, w.terrain).chunk(Math.floor(t.x / 128)).data, c = w.chunk(Math.floor(t.x / 128)).data; return o.every((v, i) => v === c[i]); })();
    // the heli body passes through the crown; the spinning rotor chops it
    const n0 = count();
    me.x = t.x; me.y = crownY - me.mask.h / 2 - 1; me.vx = me.vy = 0; me.rot = 0;
    const through = me.collide(me.x, me.y, 0).n;
    for (let i = 0; i < 30; i++) { me.x = t.x; me.y = crownY - me.mask.h / 2 - 1; me.vx = me.vy = 0; me.rotorSpeed = 34; me.chopVeg(1 / 60); me.chopT = 0; }
    const n1 = count();
    // a blast at the foot of the trunk fells it: the crown comes down
    me.x = t.x + 200; me.y = g0 + 60;
    g.explode(t.x, g0 + 1.5, 3, true);
    const n2 = count();
    return { total, inBase, trunk: trunk === MAT.WOOD, solid, same, through, n0, n1, n2 };
  });
  ok(veg.total > 40 && veg.inBase === 0, 'trees and bushes grow outside base chunks', JSON.stringify(veg));
  ok(veg.trunk && !veg.solid && veg.through === 0, 'vegetation is not solid: the heli passes through', JSON.stringify(veg));
  ok(veg.same, 'vegetation generates deterministically', JSON.stringify(veg));
  ok(veg.n1 < veg.n0 * 0.95, 'rotor chops through a crown', JSON.stringify(veg));
  ok(veg.n2 < veg.n1 * 0.4, 'a blast at the trunk fells the tree', JSON.stringify(veg));

  console.log('drone leash');
  const leash = await a.evaluate(async () => {
    const g = window.__game, w = g.world, me = g.me, { DRONE_LEASH } = await import('/src/entities.js');
    let ci = 5; while (!w.features(ci).some((f) => f.type === 'drone')) ci++;
    const f = w.features(ci).find((f) => f.type === 'drone');
    me.x = f.x; me.y = w.heightAt(f.x) + 80; g.cam = [me.x, me.y];
    await new Promise((r) => setTimeout(r, 300));
    const d = [...g.activeEnts()].find((e) => e.type === 'drone' && e.ci === ci);
    // earlier tests may have killed the heli or this drone
    g.gameOver = false; me.dead = false; d.dead = false; d.hp = d.maxHp; d.x = d.homeX; d.vx = d.vy = 0;
    // heli parked high (spotted from far) past the leash, so the chase point
    // (75 short of it) lies beyond the leash: the drone stops at its end.
    // Stepped synchronously: frame rate (CI renders a few fps) doesn't matter.
    let maxOff = 0;
    const hx = d.homeX + DRONE_LEASH + 120;
    for (let i = 0; i < 600; i++) {
      me.x = hx; me.y = w.heightAt(hx) + 120; me.vx = me.vy = 0; me.hp = me.maxHp; me.dead = false; g.cam = [me.x, me.y];
      g.update(1 / 60, { sx: innerWidth * 0.75, sy: innerHeight / 2 });
      maxOff = Math.max(maxOff, Math.abs(d.x - d.homeX));
    }
    // wherever it can be, it's simulated and drawn once on screen
    const half = g.r.half[0], edges = [];
    for (const off of [-DRONE_LEASH - 30, DRONE_LEASH + 30]) for (const e of [-1, 1]) {
      d.x = d.homeX + off; g.cam = [d.x - e * (half - 2), d.y];
      edges.push([...g.activeEnts()].includes(d));
    }
    d.x = d.homeX; me.hp = me.maxHp;
    return { maxOff: Math.round(maxOff), leash: DRONE_LEASH, vis: +me.vis.toFixed(2), dead: d.dead, edges };
  });
  ok(leash.maxOff > leash.leash - 40 && leash.maxOff <= leash.leash + 30, 'drones chase only as far as their leash', JSON.stringify(leash));
  ok(leash.edges.every(Boolean), 'a drone on screen is always active (never invisible)', JSON.stringify(leash));

  console.log('hilly terrain');
  const hp = await page('hilly');
  await hp.goto(URL + `?seed=1234&autostart=1&res=${RES}&terrain=hilly`);
  await sleep(600);
  const hill = await hp.evaluate(async () => {
    const g = window.__game, w = g.world, { World } = await import('/src/world.js');
    const relief = (wd) => { const hs = []; for (let x = -3000; x <= 3000; x += 4) hs.push(wd.rawHeight(x)); const m = hs.reduce((a, b) => a + b) / hs.length; return Math.sqrt(hs.reduce((a, b) => a + (b - m) ** 2, 0) / hs.length); };
    const b = w.nearestBase(0), pad = [w.heightAt(b.padX0), w.heightAt(b.padX1)];
    return { terrain: w.terrain, hilly: +relief(w).toFixed(1), classic: +relief(new World(1234)).toFixed(1), padFlat: pad[0] === pad[1] };
  });
  // let it play: drones/tanks/civilians all run on the steeper ground
  const t0 = Date.now(); await gameWait(hp, 4);
  const hillPlay = await hp.evaluate(() => ({ frames: window.__game.time, dead: window.__game.me.dead }));
  ok(hill.terrain === 'hilly' && hill.hilly > hill.classic * 1.8, 'hilly terrain has much more relief', JSON.stringify(hill));
  ok(hill.padFlat, 'bases stay flat on hilly terrain', JSON.stringify(hill));
  ok(hillPlay.frames > 3 && !errors.some((e) => e.startsWith('hilly')), 'hilly world plays without errors', JSON.stringify({ ...hillPlay, ms: Date.now() - t0 }));
  await hp.screenshot({ path: `${shots}/f9-hilly.png` });
  await hp.close();

  // ---- multiplayer: engineer fills replicate to the other client
  console.log('multiplayer fills');
  const p1 = await page('mp1'), p2 = await page('mp2');
  for (const [p, n] of [[p1, 'Alpha'], [p2, 'Bravo']]) { await p.goto(URL + '?mp=1'); await p.fill('#name', n); await p.click('#multi'); }
  await sleep(2500);
  const ownerIdx = (await Promise.all([p1, p2].map((p) => p.evaluate(() => window.__game.owns(0))))).indexOf(true);
  const own = [p1, p2][ownerIdx];
  ok(ownerIdx >= 0, 'someone owns the home chunk');
  await own.evaluate(() => {
    const g = window.__game, base = g.ents.get('0:0');
    for (const gun of base.guns()) gun.repair(gun.maxHp);
    g.terrainDamage(base.f.x0 + 40, base.f.h - 1, 5, 3);
  });
  // Engineers keep filling for a while and edits are in flight between clients,
  // so wait for both to agree and hold still (slow CI renders a few fps).
  const snapMp = () => Promise.all([p1, p2].map((p) => p.evaluate(() => {
    const g = window.__game, c = g.world.chunk(0);
    let h = 0; for (let i = 0; i < c.data.length; i++) if (c.data[i]) h = (h * 31 + i) >>> 0;
    return { h, damaged: g.world.damagedCells(0, 127, 200).length / 2, guns: g.ents.get('0:0').guns().map((x) => x.online) };
  })));
  await sleep(10000);
  let mp = await snapMp();
  for (let t = 0, prev = ''; t < 30; t++) {
    const key = mp.map((m) => m.h).join();
    if (mp[0].h === mp[1].h && key === prev) break;
    prev = key; await sleep(1000); mp = await snapMp();
  }
  ok(mp[0].h === mp[1].h, 'terrain (damage + fills) identical on both clients', JSON.stringify(mp));
  ok(mp[0].guns.every(Boolean) && mp[1].guns.every(Boolean), 'artillery state replicated', JSON.stringify(mp));
} finally {
  await browser?.close();
  srv.kill();
}
if (errors.length) { console.error('ERRORS:\n' + [...new Set(errors)].join('\n')); process.exit(1); }
console.log('features ok');
